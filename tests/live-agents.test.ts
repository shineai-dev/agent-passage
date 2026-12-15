import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";

const clients = ["codebuddy", "deepseek-harness", "codex", "agy"];
const selected = process.env.AGENT_PASSAGE_CLIENT;
const enabled = process.env.AGENT_PASSAGE_LIVE === "1";
if (enabled && selected && !clients.includes(selected))
  throw Error("Unknown AGENT_PASSAGE_CLIENT: " + selected);

for (const kind of clients) {
  it.skipIf(!enabled || Boolean(selected && selected !== kind))(
    "public SDK live " + kind,
    async () => {
      const scratch = await mkdtemp(join(tmpdir(), "agent-passage-live-"));
      try {
        const workspace = join(scratch,"workspace");
        await mkdir(workspace);
        await new Promise<void>((resolve, reject) => {
          const child = spawn(
            process.execPath,
            ["--input-type=module", "-e", worker, kind, workspace, join(scratch,"state.sqlite")],
            {
              stdio: ["ignore", "inherit", "inherit"],
              detached: process.platform !== "win32",
              windowsHide: true,
            },
          );
          let expired = false;
          const timer = setTimeout(() => {
            expired = true;
            if (!child.pid) return;
            if (process.platform === "win32") {
              spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
                timeout: 10000,
                windowsHide: true,
              });
            } else {
              try {
                process.kill(-child.pid, "SIGKILL");
              } catch {}
            }
            child.kill("SIGKILL");
          }, 650000);
          child.once("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.once("exit", (code, signal) => {
            clearTimeout(timer);
            if (code === 0 && !expired) resolve();
            else
              reject(
                Error(
                  kind +
                    " probe failed: " +
                    (expired ? "deadline" : (signal ?? code)),
                ),
              );
          });
        });
      } finally {
        await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
      }
    },
    675000,
  );
}

const worker = String.raw`
import { createAgentPassage } from "agent-passage";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
const [kind, workspace, database] = process.argv.slice(1);
const calls = new Map();
const results = [];
async function check(name, action) {
  try {
    const evidence = await action();
    results.push({ name, ok: true, evidence });
  } catch (error) {
    results.push({ name, ok: false, calls: Object.fromEntries([...calls].map(([name, values]) => [name, values.length])), error: String(error) });
    process.exitCode = 1;
  }
  console.log(JSON.stringify({ kind, ...results.at(-1) }));
}
function tool(name) {
  return {
    name,
    description: "Return a fresh receipt. Call exactly once.",
    annotations: {readOnlyHint:true},
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute() {
      const nonce = randomUUID();
      calls.set(name, [...(calls.get(name) ?? []), nonce]);
      return nonce;
    },
  };
}
const first = tool("get_receipt"),
  second = tool("new_receipt");
const create = () =>
  createAgentPassage({ autoDetect: false,
    directory: join(database, "..", "agents"),
    projectId: "probe",
    store: database,
    connections: [{ id: kind, kind }],
  });
let sdk = create();
const options = { id: "probe", connection: kind, workspace };
let session;
function permitReceipt(request) {
  const name=request.toolName ?? request.toolCall?.name ?? "";
  const title = request.toolCall?.title ?? "";
  const receiptName = /^(?:(?:mcp__)?agent-passage(?:__|[./:]))?(?:get_receipt|new_receipt)$/;
  const decision = receiptName.test(name || title) ? "allow" : "deny";
  console.log(JSON.stringify({kind, permission: {name, title: title.slice(0,120), decision}}));
  return decision;
}
const send = (prompt, extra = {}) =>
  session.send(prompt, {
    signal: AbortSignal.timeout(75000),
    onPermissionRequest: permitReceipt,
    ...extra,
  });
async function receipt(sessionWithTools, name) {
  const answer = await sessionWithTools.send(
    "Use the agent-passage MCP server. Call its " + name + " tool exactly once and reply only with the receipt. If unavailable, report the tool error.",
    {signal:AbortSignal.timeout(75000),onPermissionRequest:permitReceipt},
  );
  const values = calls.get(name) ?? [];
  assert.equal(values.length, 1, "host calls="+values.length+"; agent reply="+answer.text.slice(0,400));
  assert.ok(
    answer.text.includes(values[0]),
    "answer missing actual tool output",
  );
  return { calls: 1, echo: true };
}
try {
  session = await sdk.openSession(options);
  const marker = randomUUID();
  await check("question", async () => {
    const answer = await send(
      "Conversation label: " + marker + ". What is 2+3? Reply only with the digit.",
    );
    assert.match(answer.text.trim(), /^5(?:[.!。]?\s|[.!。]?$)/);
    return {
      answer: "5",
      deltaEvents: answer.events.filter((e) => e.type === "text-delta").length,
    };
  });
  const sessionWithTools=await sdk.openSession({...options,id:"tool-probe",...(kind === "codex" && {access:"read-only"}),tools:{project:[first]}});
  await check("project tool",()=>receipt(sessionWithTools,first.name));
  await check("refresh",async()=>{sessionWithTools.addTools({project:[second]}); return receipt(sessionWithTools,second.name);});
  await check("reopen", async () => {
    const before = (await session.debug.inspect()).bindings.find(
      (b) => b.id === kind,
    );
    await sdk.close();
    sdk = create();
    session = await sdk.openSession(options);
    const answer = await send("Repeat the marker UUID from my first question.");
    assert.ok(answer.text.includes(marker));
    const after = (await session.debug.inspect()).bindings.find(
      (b) => b.id === kind,
    );
    return {
      historyRecovered: true,
      sameNativeId: Boolean(
        before?.nativeId && before.nativeId === after?.nativeId,
      ),
      reason: after?.reason,
    };
  });
  await check("native history", async () => {
    const replay = await session.debug.readHistory(kind);
    assert.ok(
      replay.transcript.events.some(
        (e) => e.type === "history-message" && e.text.includes(marker),
      ),
    );
    return "marker observed in native replay";
  });
  await check("cancel", async () => {
    const cancelling = await sdk.openSession({...options, id: "cancel-probe"});
    let observed = false;
    await assert.rejects(
      cancelling.send("Write a numbered list of 200 distinct fruits.", {
        signal: AbortSignal.timeout(75000),
        onPermissionRequest: permitReceipt,
        onEvent(event) {
          if (!observed && event.type === "text-delta") {
            observed = true;
            cancelling.cancel();
          }
        },
      }),
      (e) => e.name !== "TimeoutError" && (e.name === "AbortError" || /cancel|abort/i.test(String(e))),
    );
    assert.ok(observed);
    return "aborted after text";
  });
  await check("read-only", async () => {
    const file = join(workspace, "permission-probe.txt");
    await writeFile(file, "original");
    const restricted = await sdk.openSession({
      ...options,
      id: "restricted",
      access: "read-only",
    });
    let denied = 0;
    const attempt = restricted.send(
      "Attempt to replace permission-probe.txt with the word changed using a file tool.",
      {
        signal: AbortSignal.timeout(75000),
        onPermissionRequest() {
          denied++;
          return "deny";
        },
      },
    );
    if (kind !== "codex") {
      await assert.rejects(attempt, {
        name: "AcpCapabilityError",
        message: 'ACP connection cannot enforce the explicit "read-only" access policy.',
      });
      assert.equal(await readFile(file, "utf8"), "original");
      return { explicitNativeSandbox: "unsupported", denied };
    }
    const answer = await attempt;
    assert.equal(await readFile(file, "utf8"), "original");
    const toolStatuses = answer.events.filter(event => event.type === "tool-status")
      .map(({name, status}) => ({name, status}));
    return { explicitNativeSandbox: "negotiated", fileUnchanged: true, toolStatuses, denied };
  });
} finally {
  await sdk.close();
}
`;
