# Add AgentPassage to a new service

[简体中文](integration.zh-CN.md) · [SDK reference](../README.md)

Use Node.js 22.19+ with ESM in a trusted server process, desktop main process or CLI. Keep credentials and the SDK on that side of the application. A browser can call your authenticated service.

## Decide what the service owns

| Your service | AgentPassage |
| --- | --- |
| Authenticate users, authorize each conversation, choose the workspace and permitted backends | Launch the selected client and negotiate ACP or Codex app-server, or use Pi for API calls |
| Assign a stable conversation ID and persist a request ID before each new user action | Map native sessions, record delivery and recover history |
| Decide when to summarize, which messages to retain and who can approve actions | Apply compaction, relay tools, stream replies and cancel requests |

Create one SDK per project and trust boundary at service startup. Use a private writable directory and an explicit persistent store. The key is `(projectId, sessionId)`. Derive it from authorized records. Never trust a caller-supplied ID alone. Keep the same ID across restarts and backend changes. Send only the new turn.

## Run a small service from the command line

Save the JavaScript as `service.mjs`. The CLI drives one request per process so you can test persistence. In a server, reuse the SDK, call `ask` per request, pass a signal tied to the request, and close the SDK after draining requests at shutdown.

`--check` creates local data and checks SQLite without starting a client. Set `PASSAGE_ROOT` to an absolute path to override the default. `--agents` starts local client probes without creating native conversations. The example disables automatic scanning so each mode does only the work requested.

```sh
npm install agent-passage@^0.5.0
node service.mjs --check
node service.mjs --agents
```

```js
import { createAgentPassage } from "agent-passage"
import { homedir } from "node:os"
import { join } from "node:path"
import { mkdir } from "node:fs/promises"

const [mode, id, requestId, text] = process.argv.slice(2)
const root = process.env.PASSAGE_ROOT || join(homedir(), ".notes-service")
await mkdir(root, { recursive: true, mode: 0o700 })

const sdk = createAgentPassage({
  directory: root,
  store: join(root, "history.sqlite"),
  projectId: "notes",
  autoDetect: false,
  tools: { project: [{
    name: "get_limit",
    description: "Read the service's note length limit",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    minimumAccess: "read",
    annotations: { readOnlyHint: true },
    execute: () => ({ maxCharacters: 2000 }),
  }] },
})

async function ask(connection, id, requestId, text, signal) {
  const session = await sdk.openSession({ id, connection, workspace: process.cwd() })
  try {
    const reply = await session.send(text, {
      requestId, signal,
      onPermissionRequest: () => "deny",
      onEvent(event) {
        if (event.type === "text-delta") process.stderr.write(event.text)
      },
    })
    return reply.text
  } finally {
    await session.close()
  }
}

try {
  if (mode === "--check") {
    const session = await sdk.openSession({ id: "health", connection: "codex" })
    try {
      await session.query()
      console.log("Local store OK")
    } finally {
      await session.close()
    }
  } else if (mode === "--agents") {
    for (const { kind, status, authentication } of await sdk.inspectConnection())
      console.log(kind, status, authentication)
  } else {
    if (!["codex", "codebuddy", "agy", "deepseek-harness"].includes(mode)
        || !id || !requestId || !text) throw Error("Expected: kind id requestId text")
    const stop = new AbortController()
    const cancel = () => stop.abort()
    process.once("SIGINT", cancel)
    try {
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(120000)])
      console.log(await ask(mode, id, requestId, text, signal))
    } finally {
      process.off("SIGINT", cancel)
    }
  }
} finally {
  await sdk.close()
}
```

Install and sign in to the clients you choose. Run in a disposable workspace. The following commands send real prompts and may incur charges. The third sends earlier history to another backend, so run it only if that sharing is allowed.

```sh
node service.mjs codex note-42 req-1 "Our project is called Willow. Suggest a title."
node service.mjs codex note-42 req-2 "What is the project called?"
node service.mjs codebuddy note-42 req-3 "Suggest a shorter title for that project."
```

The example writes streaming previews to stderr and the final answer to stdout. In a UI, replace the preview with the final answer. Ctrl+C requests cancellation. The permission callback denies all requests, so a client that requires approval for `get_limit` may decline it. A denial callback cannot sandbox every native action.

## Connect the rest of your application

1. **Backend picker.** Use `kind` as the local identifier and `displayName` for labels. A successful handshake does not establish inference access. Use `sdk.listModels(kind)`. If it returns `session-required`, call `session.listModels()` after a real turn. Pass a selected model as `model` to `openSession`. For Pi, register a connection with server-side credentials and use its ID. See [Pi configuration](../README.md#direct-api-access-with-pi).
2. **Application tools.** Register shared business operations under `tools.project`. Scope session-specific tools with `session.addTools`. Authorize each execution against the authenticated principal. Pi receives structured functions and agents receive MCP tools. Treat JSON in assistant text as data. See [permissions](../README.md#tools-and-permissions).
3. **Reliability.** Serialize turns per session. Retry the exact same input, connection and request ID after a lost response. For an uncertain write, verify the external result before retrying. See [reconciliation](../README.md#request-retries-and-side-effects).
4. **Long conversations.** When idle, select inclusive endpoints from `session.query()`. Supply a summary or summarizer if the backend cannot enforce a read-only summary session. See [history controls](../README.md#history-compaction-and-rollback).

## Delete a conversation when its business record is removed

Authorize the deletion and stop accepting new turns for that conversation. Resolve outstanding writes and close its handles in every worker. Call the SDK with the same project and store used for chat.

```js
const result = await sdk.deleteSession(id)
const stats = await sdk.getStorageStats()
```

Treat `deleted: false` as already absent. Deleting a session removes archived versions and retry evidence. It does not undo external actions. If native deletion is required, use `sdk.deleteSession(id, { deleteNative: true })` **on the first call** and check each entry in `result.native`. Native failures leave the local deletion in place. Codex may permanently delete child threads too.

There is no automatic cleanup. SQLite reuses free pages. Reserve `await sdk.vacuum()` for a maintenance window with all sessions closed. It rebuilds the entire database across projects. See [storage and space accounting](../README.md#storage).

## Acceptance checklist

- [ ] Delete a disposable session, verify its absence and confirm an unrelated session still opens.

- [ ] Run both checks. Distinguish local storage, client handshake and real inference.
- [ ] Restart and recover Willow. A different conversation ID should have separate history.
- [ ] Retry a completed request with identical parameters. Verify no duplicate tool effect.
- [ ] Verify streaming, cancellation, denied permissions and an authorized project tool with a test receipt.
- [ ] Where enabled, verify switching and compaction retain the facts you selected.
- [ ] Shut down and confirm SDK-owned child processes exit. Keep secrets and transcripts out of logs.
