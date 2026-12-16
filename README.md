# AgentPassage

**English** · [简体中文](README.zh-CN.md)

[![npm](https://img.shields.io/npm/v/agent-passage)](https://www.npmjs.com/package/agent-passage)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](https://www.apache.org/licenses/LICENSE-2.0)

**AgentPassage is a Node.js SDK that gives your app one TypeScript interface for multiple AI agents.**

[Integration guide for new services](docs/integration.md) · [Discover agents and list models](#discover-local-agents-and-list-models)

Choose an agent when you open a session. You get an `AgentSession` with the same `session.send()`, `session.cancel()`, and `session.query()` methods across all backends.

The SDK runs inside your application. It launches local agents and talks to CodeBuddy, DeepSeek Harness, and agy CLI over the **Agent Client Protocol (ACP)**. It uses **app-server** for Codex. Both paths expose the same streaming events and permission callbacks.

```text
Your application
    │  sdk.openSession({ id, connection }) → session.send(message)
    ▼
AgentPassage
    ├── Agent Client Protocol (ACP) ── CodeBuddy · DeepSeek Harness · agy CLI
    ├── Codex app-server ───────────── Codex
    └── Pi ─────────────────────────── Direct model APIs
```

For example, CodeBuddy can draft a proposal and Codex can review it in the same conversation. Keep the session `id`, switch the `connection`, and send the follow-up question. AgentPassage tracks each backend's native session ID and supplies the history it needs.

Each agent keeps its own tools. To add an application function such as `lookupOrder`, register it once as a [project tool](#register-application-tools). AgentPassage exposes it to agents through the Model Context Protocol (MCP) and to direct model APIs through function calling.

## Quick start

Version 0.5.0 probes local clients in the background by default. This example disables automatic checks to launch only the selected connection.

Install the package in a Node.js **22.19+** project that uses ESM (`.mjs` or `"type": "module"`).

```sh
npm install agent-passage
```

Install and sign in to at least one of CodeBuddy or Codex. Save the following as `chat.mjs`. Each invocation uses one agent and may incur charges. For a local test without a client or API key, use the [offline example](#example-without-credentials).

~~~js
import { createAgentPassage } from "agent-passage";

const [connection, message] = process.argv.slice(2);
if (!connection || !message) throw new Error('Usage: node chat.mjs <buddy|codex> "message"');

const sdk = createAgentPassage({
  autoDetect: false,
  directory: "~/.agent-passage-demo",
  connections: [
    { id: "buddy", kind: "codebuddy" },
    { id: "codex", kind: "codex" },
  ],
});

try {
  const session = await sdk.openSession({ id: "demo", connection });
  const reply = await session.send(message, {
    onPermissionRequest: () => "deny",
  });
  console.log(reply.text);
} finally {
  await sdk.close();
}
~~~

Run both commands from the same directory. If you have only one client, use its connection name for both turns.

```sh
node chat.mjs buddy "Draft a two-sentence proposal for a reading app."
node chat.mjs codex "What is the biggest risk in that proposal?"
```

Your app reopens `demo` and supplies only the follow-up question. The SDK may forward prior messages and tool results to the new provider. Switch only when you can share that data.

`directory` stores agent data or group bindings. The SDK's SQLite database defaults to `agent-passage.sqlite` in the working directory. Set `store` to choose a different path. Codex threads remain visible in a dedicated group.

### Find your task

| Task | Guide |
| --- | --- |
| Try the SDK | [Offline demo](#example-without-credentials) · [Installation notes](#installation-notes) |
| Connect a backend | [Local agents](#local-agents) · [Pi and model APIs](#direct-api-access-with-pi) · [Configuration](#configuration-reference) |
| Manage a session | [Native directories and groups](#native-session-directories-and-groups) · [Send and cancel](#sending-and-cancelling-requests) · [Resume or switch](#resuming-sessions-and-switching-connections) |
| Give an agent tools | [Tools and permissions](#tools-and-permissions) · [Built-in tools](#built-in-tools-for-direct-pi-connections) · [Web search](#provider-hosted-web-search) |
| Control history and retries | [Compaction and rollback](#history-compaction-and-rollback) · [Retries and side effects](#request-retries-and-side-effects) |
| Extend or troubleshoot | [Storage](#storage) · [Custom backends](#extend-the-sdk-with-a-backend) · [Debugging](#debugging-and-troubleshooting) · [Verification](#verification) |

## Installation notes

This guide covers the 0.5.0 API. Check your installed version with `npm ls agent-passage`. The package uses the Node.js filesystem, child processes, and `node:sqlite`. Run it in a server, CLI, or desktop main process. Browser applications should call their own backend.

Import only from `"agent-passage"`. If you bundle your app, keep the SDK external so a child process can load `dist/mcp/stdio.js` from disk.

To build a local tarball, run these PowerShell commands in the SDK repository. Then switch to your application directory in the same shell and run `npm install "$packagePath"`. The archive contains runtime code, type declarations, the stdio bridge, and both READMEs.

```powershell
npm ci
npm run build
$archive = npm pack --json --pack-destination $env:TEMP | ConvertFrom-Json
$packagePath = Join-Path $env:TEMP $archive[0].filename
$packagePath
```

## Example without credentials

Save the following as `demo.mjs` and run `node demo.mjs`. The in-memory echo adapter exercises request retries, connection switching, compaction, and rebasing without a network call, client login, or SQLite file.

```js
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createAgentPassage, MemorySessionStore } from "agent-passage";

const sdk = createAgentPassage({
  directory: "~/.agent-passage-demo",
  autoDetect: false,
  projectId: "demo",
  store: new MemorySessionStore(),
});
sdk.registerAgent({
  kind: "echo",
  async connect() {
    return {
      async inspect() { return { mcp: "none", restore: false }; },
      async open() {
        return {
          id: randomUUID(),
          effective: {},
          async *run(input, _host, signal) {
            signal.throwIfAborted();
            yield { type: "text-delta", text: "Echo: " + input.message };
            yield { type: "turn-end", stopReason: "stop" };
          },
          async close() {},
        };
      },
      async close() {},
    };
  },
});
sdk.registerConnection({ id: "a", kind: "echo" });
sdk.registerConnection({ id: "b", kind: "echo" });

try {
  const first = await sdk.openSession({ id: "interview-7", connection: "a" });
  const result = await first.send("Round one", { requestId: "r1" });
  const retry = await first.send("Round one", { requestId: "r1" });
  assert.equal(retry.text, result.text);
  assert.equal((await first.query()).messages.length, 2);
  await first.close();

  const session = await sdk.openSession({ id: "interview-7", connection: "b" });
  await session.send("Round two", { requestId: "r2" });
  const before = await session.query();
  assert.equal(before.messages.length, 4);

  const { compressionId } = await session.compactContext({
    fromMessageId: before.messages[0].id,
    toMessageId: before.messages[1].id,
    expectedHistoryVersion: before.historyVersion,
    summary: "Round one is complete.",
  });
  const trace = await session.debug.compression(compressionId);
  assert.equal(trace.inputs.length, 2);

  const after = await session.query();
  await session.rebase({
    afterMessageId: compressionId,
    expectedHistoryVersion: after.historyVersion,
    operationId: "revise-2",
  });
  await session.send("Revised round two", { requestId: "r3" });
  const { messages } = await session.query();
  console.log(messages.map(m => m.text));
} finally {
  await sdk.close();
}
```

The example prints `Round one is complete.`, followed by `Revised round two` and `Echo: Revised round two`. The echo adapter demonstrates the SDK lifecycle. A production adapter also passes `input.history` to its backend and handles permissions, recovery, and cancellation.

## Discover local agents and list models

The SDK starts background checks for registered local agents on startup and registration. This can start installed CLI processes and create adapter directories. Set `autoDetect: false` for API-only apps, isolated tests, or manual checks. The built-in probes do not create native sessions, send prompts, or read client history files. A client may use its own network services during initialization.

```js
import { createAgentPassage } from "agent-passage"

const sdk = createAgentPassage({ directory: "~/.myapp" })
const off = sdk.on("agent:detected", ({ kind, status }) => console.log(kind, status))
try {
  const agents = await sdk.inspectConnection()
  const agent = agents.find(a => a.available && a.authentication !== "required")
  if (agent) {
    const catalog = await sdk.listModels(agent.kind)
    console.log(catalog.status, catalog.models)
    const session = await sdk.openSession({ id: "example", connection: agent.kind })
    await session.close()
  }
} finally {
  off()
  await sdk.close()
}
```

- `sdk.inspectConnection()` checks all discoverable local adapters, including unavailable ones. `sdk.inspectConnection("codex")` checks one agent or explicit connection ID. Concurrent checks of the same target share a probe. At most four checks run at once. `detectionTimeoutMs` defaults to 15000 per running check.
- `sdk.getAgents()` returns completed local results from memory. Listen for `agent:detecting`, `agent:detected` and `agent:changed`. Each subscription returns an unsubscribe function.
- `connected` means client initialization succeeded. `configured` means a Pi configuration was accepted locally. Neither proves inference access. Authentication can remain `unknown`. Failures report `unavailable`, `auth-required`, `timeout` or `error`. Unregistered IDs reject.
- Use a local plugin `kind` directly as a connection ID for default settings. Explicit connections take precedence. Pi requires an explicit connection and is excluded from local discovery.
- `sdk.listModels(id)` and `session.listModels()` return `{ connectionId, status, models, source?, currentModelId?, defaultModelId? }`. Codex uses the client catalog. Pi uses its local catalog or the configured custom model. A catalog entry does not guarantee account access.
- ACP usually supplies model choices on an active session. Query the session after its first turn. Without a matching live session or cached catalog, `session-required` means you can opt into `sdk.listModels(id, { allowSessionCreation: true })`. This may leave a native conversation even after close. No prompt is sent. `refresh: true` bypasses the SDK catalog cache. `unsupported`, `error` and an empty `available` list have distinct meanings.

Use `kind` for identity and `displayName` for UI labels. The SDK exports `CODEX_KIND`, `CODEBUDDY_KIND`, `DEEPSEEK_HARNESS_KIND`, `AGY_KIND` and `PI_KIND`.

New local plugins implement `AgentPlugin` with a unique `kind`, `detect({ config, signal })` and `connect(config)`. Return `{ available, version?, authentication?, capabilities? }` from detection, respect cancellation, release resources, and omit credentials. Set `type: "api"` to exclude a plugin from startup scans. Legacy adapters with only `kind` and `connect` remain usable via explicit connections.

## Live connections

### Local agents

Install the client and sign in. Make sure the process running the SDK can launch the client. Save the CodeBuddy example below as `interview.mjs` and run `node interview.mjs`. Each subsequent run resumes the same application session and starts a new turn. Live calls may incur charges.

```js
import { randomUUID } from "node:crypto"
import { createAgentPassage } from "agent-passage"

const sdk = createAgentPassage({
  directory: "~/.interview-demo",
  projectId: "interview-demo",
  store: "interview.sqlite",
  connections: [
    { id: "interviewer", kind: "codebuddy" },
    { id: "reviewer", kind: "codex" },
  ],
})
try {
  const session = await sdk.openSession({
    id: "interview-7",
    connection: "interviewer",
    workspace: process.cwd(),
  })
  const answer = await session.send("Based on our earlier discussion, ask me a new interview question.", {
    requestId: randomUUID(),
    signal: AbortSignal.timeout(90_000),
    onPermissionRequest: () => "deny",
  })
  console.log(answer.text)
} finally {
  await sdk.close()
}
```

| `kind` | Client and transport | Verification and limitations |
| --- | --- | --- |
| `codebuddy` | CodeBuddy Code over ACP | Live tests covered tools, tool refresh, reopening sessions, and native history replay. Cancellation passed a separate retest. |
| `deepseek-harness` | DeepSeek Harness over ACP. Windows uses the desktop host. | The acceptance environment lacked credentials for the default model. The client did not advertise support for loading history. |
| `agy` | agy CLI over ACP | Live tests covered tools, tool refresh, reopening sessions, replay, and cancellation. Newly added tools become available on subsequent turns. |
| `codex` | Codex CLI over app-server stdio | Live tests covered reopening sessions, replaying active threads, tools, cancellation, and explicit negotiation of read-only access. |
| `pi` | Pi AI SDK over the model API | The SDK manages effective history and tool calls using provider credentials. |

These results apply to the versions and environments tested. During acceptance testing, all three built-in ACP adapters rejected explicit requests for native read-only access when they could not enforce it. See the [verification records (Chinese)](docs/verification.md).

### Direct API access with Pi

Use the following array for `connections` in the example above and set `connection` to `"api"` in `openSession`. This example uses a custom endpoint compatible with Chat Completions. Set the environment variables in your application. Set `MODEL_BASE_URL` to the protocol’s base URL, which may end in `/v1` depending on the provider.

```js
const connections = [{
  id: "api",
  kind: "pi",
  provider: "my-gateway",
  api: "openai-completions",
  model: process.env.MODEL_ID,
  baseUrl: process.env.MODEL_BASE_URL,
  apiKeyEnv: "MODEL_API_KEY",
}]
```

For a provider and model in Pi’s catalog, you can omit `baseUrl`. The protocol must match the catalog entry. For a model outside the catalog, supply `baseUrl` and preferably set `api` explicitly. SDK tools require a model that supports function calling. Provider-hosted search also requires the protocol support described below.

## Native session directories and groups

Starting with 0.3.0, every call to `createAgentPassage` requires a `directory`. Give each application a stable directory that only the current user can write to, such as `~/.interview-demo` or `~/.study-demo`. You can use an absolute path, a path starting with `~/`, or a relative path. The SDK resolves relative paths at initialization and creates subdirectories as needed when a native agent first connects.

~~~js
import { createAgentPassage } from "agent-passage"

const sdk = createAgentPassage({
  directory: "~/.interview-demo",
  projectId: "interview-demo",
  nativeSessions: { mode: "auto", groupName: "AgentPassage" },
  connections: [
    { id: "review", kind: "codex" },
    { id: "coach", kind: "deepseek-harness" },
  ],
})
try {
  console.log(sdk.getNativeSessionPlan("review"))
  // { mode: "grouped", directory: ".../.interview-demo/codex", groupName: "AgentPassage" }
} finally {
  await sdk.close()
}
~~~

| Backend | Default strategy | Directory use and limitations |
| --- | --- | --- |
| Codex | `grouped` | `codex/thread-section.sqlite` stores the native Section ID. Codex keeps its existing login, configuration, and native storage. Threads remain visible in the client. Restarting with the same directory reuses the group, even after a user renames it, because the SDK tracks it by ID. If the mapping is lost or the group is deleted, the SDK creates a new group. |
| CodeBuddy | `isolated` | CodeBuddy uses `codebuddy/` for configuration and retains the user’s home directory. Existing plugins and custom settings may no longer load. |
| DeepSeek Harness | `isolated` | `deepseek-harness/sessions.patch.yml` points session storage to `sessions/` and preserves the existing profile and credential paths. Other data, including attachments, may be shared. |
| agy | `isolated` | `agy/data/` holds sessions, indexes, and some application data. You can reuse the existing login. You may need to reconfigure MCP servers, plugins, and settings. |
| Pi or a custom backend without a declared strategy | `shared` | Pi has no local agent history. Custom adapters retain their own storage behavior, with no isolation guarantee from the SDK. |

**Keep your existing `store` when upgrading.** Setting `directory` does not move the SDK database, change the workspace for file tools, or migrate existing client sessions. Connections of the same kind share a subdirectory under the same root, regardless of `projectId`. If accounts need separate directories, use separate SDK instances.

Omit `nativeSessions` to use the defaults above. `groupName` applies only to newly created groups. A connection’s `nativeSessionMode` overrides the global `mode`. Specify `shared` to use the client’s default storage. Requesting `isolated` or `grouped` on a backend that does not support it raises an error. If group or directory setup fails, the SDK does not fall back to shared storage. `getNativeSessionPlan(id)` returns the plan without starting the client or checking login status. A separate directory provides neither a guarantee of privacy from the cloud service nor OS-level security isolation.

Custom adapters can declare `nativeSessionStrategy: "isolated"` or `"grouped"` and apply the strategy from `config.nativeSessions` in `connect(config)`. The SDK omits this field in shared mode. The SDK resolves paths. The adapter must use the same storage location when creating, resuming, reading, and closing sessions. Calling a lower-level adapter factory directly bypasses the SDK’s automatic strategy selection.

## Configuration reference

| API | Options and defaults |
| --- | --- |
| `createAgentPassage(options)` | Requires `directory`. `projectId` defaults to `"default"` and `store` defaults to `agent-passage.sqlite` in the current directory. Optional fields are `nativeSessions`, `connections`, `tools`, `getAccess`, `operations`, and `summarize`. |
| `sdk.registerAgent(adapter)` | Registers an adapter by its unique `kind`. The SDK registers all five built-in kinds automatically. Duplicate registration fails. |
| `sdk.registerConnection(config)` | Requires `id` and `kind`. You can also supply connections in bulk at initialization. Connection IDs must be unique within the SDK instance. Both registration methods return the SDK. |
| `sdk.openSession(options)` | Requires `id` and `connection`. Accepts optional `workspace`, `model`, `access`, `tools`, and `mcpServers`. Session values for workspace, model, and access level override the corresponding connection values. The returned handle exposes `id` and `connection`. |
| `session.close()` | Aborts active requests on this handle and releases its resources. Application history persists so you can reopen the session later. |
| `sdk.close()` | Closes handles, connections, and any database the SDK created. Await it in a `finally` block when shutting down the application. The caller manages any Store it supplies. |

Use the exported `PiConnectionConfig` type to check **Pi connection fields**. The general `AgentConnectionConfig` type accepts adapter-specific fields, so some misspellings can pass compile-time checks.

| Options | Behavior |
| --- | --- |
| `provider`, `model`, `api`, `baseUrl` | Aliases for `provider` are `providerId` and `providerName`. The other fields accept `modelId`, `protocol`, and `endpoint`, respectively. Avoid supplying conflicting values through aliases. |
| `apiKeyEnv`, `apiKey`, `headers` | Supply an environment variable name or array of names, an explicit API key, and request headers, respectively. An explicit key takes precedence. Keep keys out of the repository and debug output. |
| `maxToolSteps`, `webSearch` | Each turn allows up to 16 tool follow-up steps by default. Provider-hosted search is off by default. |
| `contextWindow`, `maxTokens` | Set the context budget and output limit. When the context window is known, the SDK conservatively estimates usage from the UTF-8 byte count of the serialized input plus an output allowance. It may reject a request before the actual token limit is reached. |
| `reasoning`, `input` | Declare a custom model’s reasoning capability and input modalities. `input` can include `text` and `image`. The current public `send` method accepts a string. |

Pi supports the protocol identifiers `openai-completions`, `openai-responses`, `openai-codex-responses`, `azure-openai-responses`, `anthropic-messages`, `google-generative-ai`, `google-vertex`, `bedrock-converse-stream`, `mistral-conversations`, and `pi-messages`. Credential requirements and feature support vary by protocol.

## Sending and cancelling requests

Use these snippets with an open `session` or `sdk` before closing resources. Generate a new request ID for each new application operation. For a retry, retrieve the same ID from your application’s persistent records.

```js
const controller = new AbortController()
const pending = session.send("Explain how session recovery works in the src directory.", {
  requestId: "analysis-7-v1",
  signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]),
  onEvent(event) {
    if (event.type === "text-delta") process.stdout.write(event.text)
    if (event.type === "tool-status") console.log(event.name, event.status)
  },
  onPermissionRequest: () => "deny",
})
// When the user clicks Stop, call controller.abort() or session.cancel().
const { text, events, requestId } = await pending
```

- `send(text, options?)` returns a `Promise<SendResult>`. If you omit `requestId`, the SDK generates a UUID. Use the result’s `text` as the final answer to avoid displaying both the streamed text and the full answer twice.
- `onEvent` can be asynchronous. Append `text-delta` to the displayed text, replace it with `final-text`, and merge `tool-status` updates by `toolCallId`. The `turn-end` event provides `stopReason`. Backends may also emit `history-message` and `native-compaction`. Event availability varies by protocol. Return promptly from callbacks. On a successful turn, the end callback runs after the result has been persisted. If that callback throws, use the original request ID to verify the result.
- Send requests serially within each application session. Wait for the current promise to settle before sending another request, switching connections, or rewriting history. Cancellation can cause the request to reject, so handle that in your application. Cancellation cannot undo tool writes that have already occurred.

## Resuming sessions and switching connections

| Identifier | Ownership and scope | Example |
| --- | --- | --- |
| `projectId` + `openSession.id` | Chosen by the application and persisted by the Store | `interview-demo` + `interview-7` |
| `connection.id` | Backend configuration selected by the application | `interviewer`, `reviewer` |
| Native session ID | The SDK maintains the currently valid binding for each connection | ACP session, Codex thread |
| `requestId` | Identifies one application operation | Reuse it when retrying the same send |

After a restart, use the same Store, project ID, and session ID, and register the connections and tool implementations again. To switch backends, keep the application identifiers and change only the connection.

```js
const id = session.id
await session.close()
const review = await sdk.openSession({
  id, connection: "reviewer", workspace: process.cwd(),
})
await review.send("Based on the interview so far, list the topics that need follow-up questions.")
await review.close()
```

The SDK uses valid delivery receipts and verifiable native history to decide whether to reuse the native session, resume it and send the missing suffix, or create a new native session and send the full effective history. It checks again when you switch back to a previous connection. Your application does not need to assemble the messages itself. Switching backends may send the current history and tool results to another service provider. Confirm that you have authorization to share that data before switching.

## Tools and permissions

| Registration | Direct Pi connections | External agents |
| --- | --- | --- |
| `tools.builtin` | Merged with the built-in file and web tools | Not forwarded |
| `tools.project` | Available as native function tools | Available through the session’s MCP stdio bridge |
| Client-native tools | Not applicable | Determined by the client and its permission policy |

### Register application tools

Tools passed to `createAgentPassage({ directory, tools })` apply to every session on that SDK instance. Tools passed to `openSession({ ..., tools })` or `await session.addTools(tools)` apply only to that application session. The following example adds a read-only project tool to an open `session`. The host looks up the score using the session ID supplied by the SDK, so the model cannot select another user’s interview.

```js
const scores = new Map([["interview-7", 7]])
const getScore = {
  name: "get_score",
  description: "Read the score for the current interview",
  minimumAccess: "read",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute(_input, invocation) {
    invocation.signal?.throwIfAborted()
    return { score: scores.get(invocation.sessionId) ?? null }
  },
}
await session.addTools({ project: [getScore] })
const answer = await session.send("Call get_score and report the score for this interview.")
console.log(answer.text)
```

- In TypeScript, you can declare the tool as `const getScore: CatalogTool = ...`. The execution arguments are the input to validate and `{ sessionId, requestId, signal? }`. Return a safely JSON-serializable result, or `null` for an empty result. Mark write tools explicitly with `minimumAccess: "write"` and recheck the current user’s permissions inside the application function.
- The SDK merges registrations separately for each scope. A name collision rejects the entire batch. Reopening the same session ID on the same SDK instance retains session-level registrations, so register them only once. After a process restart, supply the previously recorded session tool names and their implementations again for that session. The public API supports adding session tools. It has no method for removing them dynamically.
- Each turn uses the tool snapshot taken at its start. The next turn checks for catalog changes. Pi builds a new request. The MCP bridge attempts to notify the client and waits for it to list the tools, rebuilding if necessary. If an upgrade changes the SDK-level tool list, use the new configuration on a new SDK instance. Changes confined to a function body leave the public definition hash unchanged.
- Native function calls and MCP invoke tools. The SDK delivers JSON in a model’s answer to the application as text. When parsing an application report, never use that text to trigger tool execution.

### Permission checks

1. Set `access` to `"read-only"` or `"read-write"`. If omitted, the SDK filters host tools for read-only access by default. External agents remain subject to their own permission controls. Request access explicitly when you require a native sandbox. The request fails if the SDK cannot negotiate it. Read-only access still permits web fetching.
2. At initialization, you can supply `getAccess(identity, requested)`. The identity contains `projectId`, `sessionId`, `connectionId`, and an optional `workspace`. Return the access level you can grant, synchronously or asynchronously, or return `undefined` to revoke host access. The SDK checks access both when preparing tools and when executing them. The application still needs its own user authentication and any required native sandbox.
3. Pass `onPermissionRequest(request)` to `send` to handle permission requests from the underlying agent. Inspect `requestId`, the optional `toolName`, `reason`, and any protocol-specific details. Return `"allow"` or `"deny"`, directly or in a Promise. The default is to deny. Allow only specific operations the host explicitly recognizes, accounting for any MCP name prefix the client may add. This callback does not automatically intercept every application tool invocation.

### Additional MCP servers

For ACP clients that support MCP over stdio, pass `mcpServers` to `openSession` to configure external processes. Use trusted executables and absolute paths. AgentPassage starts its own project tool bridge automatically.

```js
const mcpServers = [{
  name: "docs",
  command: process.execPath,
  args: ["/absolute/path/to/docs-server.mjs"],
  env: [{ name: "DOCS_MODE", value: "readonly" }],
}]
```

External servers handle their own authorization and execution. The configuration format depends on the adapter. Direct Pi connections do not consume the external MCP server list. Register functions with the host for Pi.

## Built-in tools for direct Pi connections

Specify an absolute `workspace` path when opening a Pi session. The application calls `session.send()`, and the model supplies the arguments below through native tool calls. File paths are relative to the workspace. Four read-only file tools and two web tools are available by default. The five write tools require an explicit grant of `access: "read-write"`. External agents use their own native capabilities. The SDK does not forward these built-in tools over MCP.

| Tool | Example arguments and behavior |
| --- | --- |
| `list_directory` | `{path:"src"}` lists one directory level. |
| `search_files` | `{path:"src", pattern:"**/*.ts"}` finds files by glob under the specified directory and returns workspace-relative paths. The legacy `query` argument still searches for literal content. |
| `search_content` | `{glob:"src/**/*.ts", pattern:"^export\\s+function", ignoreCase:true, limit:50}` matches an RE2 regular expression line by line and returns `path`, the one-based `line` number, and `text`. Backreferences and lookaround are unsupported. |
| `read_file` | `{path:"src/app.ts", startLine:20, endLine:40}` reads lines 20 through 40 inclusive. The legacy zero-based `offset` and `limit` form is also supported. Use only one form per call. |
| `fetch_url` | `{url:"https://example.com/"}` returns the raw UTF-8 text, final URL, status code, content type, and byte count. |
| `extract_content` | Supply exactly one of `{url}` or `{html}` to extract `title` and `text` without executing page scripts. |
| `write_file` | `{path:"notes.txt", content:"Original text"}` writes the entire file. |
| `edit_file` | `{path:"notes.txt", oldText:"Original text", newText:"Revised text", replaceAll:false}` replaces literal text. |
| `move_file` | `{source:"a.txt", destination:"b.txt"}` moves a file without overwriting an existing destination. |
| `delete_file` | `{path:"a.txt"}` deletes files only. |
| `create_directory` | `{path:"notes/reviews"}` creates a directory. |

For example, send “Find all TypeScript files under src. Search for exported function declarations and list the filenames and line numbers. Then read the 10 lines before and after the first match and explain the implementation.” The model can call `search_files`, `search_content`, and `read_file` in sequence. These operations require neither a local installation of rg nor shell access.

A file read returns up to 256 KiB. Each search scans at most 5,000 files and returns 200 items by default, with a maximum of 500. Content searches skip files larger than 1 MiB and files containing null bytes. Each matching line returns up to about 4 KiB. In large repositories, narrow the search with `path` and check `truncated`. Writes to the same workspace run serially within a process. There is no cross-process lock. Moving files requires filesystem support for hard links.

The web tools allow HTTP(S) GET requests to public addresses, including in read-only mode. Keep secrets out of URLs. Each fetch allows up to 10 seconds, five redirects, and 256 KiB. Compressed responses are rejected. HTML supplied directly is also limited to 256 KiB. Treat web content as external source material. If local DNS resolves a domain to a reserved address, the SDK refuses the connection even if the user can reach the site in a browser.

## Provider-hosted web search

Enable provider-hosted search on a Pi connection with `webSearch: true`. It is off by default and may incur provider charges. It operates independently of the two web tools above. The SDK neither runs a local search engine nor registers a function of the same name. Summary requests always disable this option.

The following TypeScript configuration can replace the connections array in the live connection example. Set `OPENAI_MODEL` and `OPENAI_API_KEY`, then open a session with `connection: "research"`. Choose a model in the Pi catalog that supports web search through the Responses API.

```ts
import type { PiConnectionConfig } from "agent-passage"

const model = process.env.OPENAI_MODEL
if (!model) throw new Error("Missing OPENAI_MODEL")
const connections = [{
  id: "research", kind: "pi", provider: "openai",
  api: "openai-responses", model,
  apiKeyEnv: "OPENAI_API_KEY", webSearch: true,
}] satisfies PiConnectionConfig[]
```

| Provider | Pi `api` | Configuration sent to the provider |
| --- | --- | --- |
| [OpenAI](https://developers.openai.com/api/docs/guides/tools-web-search) `openai`, [xAI](https://docs.x.ai/developers/tools/web-search) `xai` | `openai-responses` | Appends `web_search` to `tools` |
| [Claude](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool) `anthropic` | `anthropic-messages` | Sends `web_search_20250305` with the name `web_search` |
| [Gemini](https://ai.google.dev/gemini-api/docs/google-search) `google` | `google-generative-ai` | Sends `googleSearch` and `includeServerSideToolInvocations`. Limited to Gemini 3 and 4 series models that support mixed tools |
| [DeepSeek](https://api-docs.deepseek.com/guides/web_tools/) `deepseek` | `openai-completions` or `openai-responses` | Sends `deepseek_web_search` |
| [Alibaba Cloud Model Studio (Chinese)](https://help.aliyun.com/zh/model-studio/web-search) `dashscope`, `qwen`, `alibaba`, `alibaba-cn` | `openai-completions` or `openai-responses` | Sends `enable_search: true` for Completions and `web_search` for Responses |
| [Mistral](https://docs.mistral.ai/studio/agents/agent-tools/websearch) `mistral` | `mistral-conversations` | Sends `web_search` |

For a custom gateway, supply its `baseUrl` and the matching provider and protocol. OpenAI format compatibility alone does not establish search support. Enabling search for an unlisted combination raises an error. The provider determines availability by model, region, and account permissions, as well as compatibility with function calling. The model decides whether to search. This version returns the answer text supplied by Pi. Search events and structured citations have no common format across providers, and the tool execution log cannot tell you whether the provider ran a search. Before displaying sources, check the target endpoint’s citation requirements and response format.

## History compaction and rollback

`await session.query()` returns `{ historyVersion, messages }`. Each message in the effective history has an `id`, `role`, `text`, `sequence`, `turn`, `createdAt`, and optional `requestId`. The roles are `system`, `user`, `assistant`, and `tool`. A turn can contain multiple tool records, so code that assumes two messages per turn can miss part of the history.

### Compact a range

The application decides which messages belong together. This example selects one completed turn. You can also choose start and end IDs spanning several exchanges. Messages before and after the range stay in the effective history.

```js
const { historyVersion, messages } = await session.query()
const round = messages.filter(m => m.turn === 1)
if (round.length) {
  const result = await session.compactContext({
    fromMessageId: round[0].id,
    toMessageId: round.at(-1).id,
    expectedHistoryVersion: historyVersion,
    keepMessages: [round[0].id],
    summaryPrompt: "Preserve the candidate’s supporting evidence, technical weaknesses, and topics for follow-up questions.",
  })
  const trace = await session.debug.compression(result.compressionId)
  console.log(result.historyVersion, trace.inputs.length)
}
```

- Both endpoints are inclusive. List IDs in `keepMessages` to preserve the original text of selected messages within the range. Both the range and the keep list must keep each tool call together with its result.
- If the application already has a report, pass `summary: reportText` to skip model generation. Otherwise, the SDK uses the `summarize: async ({ messages, prompt, tools }) => ...` function supplied at initialization, if present. The function receives an empty `tools` array and must return a nonempty string. Without that function, the SDK requests a separate read-only session, injects no host tools, and denies permission requests. For clients that cannot enforce read-only access, supply your own summary or summarization function.
- The built-in summarizer encloses escaped history in `<conversation>` tags and instructs the model to summarize only. `summaryPrompt` guides the content and format. The tags cannot enforce tool permissions.
- On success, the SDK returns `{ compressionId, historyVersion }`. The summary message ID is `compressionId`. The summary and the retained originals, in their original order, replace the selected range. The SDK retires old bindings. Each connection establishes a binding from the new history on its next send. The original messages remain in the local debug archive, so compaction cannot permanently erase data.
- The client controls native automatic compaction. The SDK can record observable events, but it cannot direct an arbitrary ACP client to compact a precise range. Application-initiated compaction operates on the SDK’s effective history.

### Revise an earlier answer

Identify **the last message to keep**. To answer a question again, use the question itself as the anchor. This example assumes the interviewer’s question is the last assistant message to retain. The application supplies `questionId`, `editId`, and `newAnswer`.

```js
const beforeEdit = await session.query()
await session.rebase({
  afterMessageId: questionId,
  expectedHistoryVersion: beforeEdit.historyVersion,
  operationId: editId,
})
await session.send(newAnswer, { requestId: editId + "-answer" })
```

`rebase` returns `{ historyVersion }`. To retry the same operation, reuse the original arguments and operation ID. The SDK can trace an anchor through the source messages of a current summary. Subsequent invalidated history drops out of the effective context. Send the replacement answer with a new request ID. External database writes and file changes remain in effect.

Both operations require an idle session with no pending side effects. Compaction and rollback change `historyVersion`. Appending ordinary turns does not create a history version per turn. Serialize concurrent application decisions in the application itself. The history version cannot serve as a per-write counter.

## Request retries and side effects

| State or symptom | Application action |
| --- | --- |
| Retrying a completed request | Use the same project, session, connection, `requestId`, and original text. Use the stored result returned by the SDK without relying on streaming callbacks to replay. |
| Failure before sending | Resolve the configuration or permission issue. Once you have confirmed that the original request was never sent, retry with the same arguments. |
| `TURN_PENDING` or unconfirmed delivery of the previous turn | Inspect `debug.inspect().requests`, tool records, and any available native history first. Avoid resending the same operation with a different ID. |
| `OPERATION_PENDING` or an uncertain write tool result | Check the application’s system of record. Configure `operations.lookup`, then call `await session.reconcileOperations()`. Continue blocking duplicate operations while the outcome is uncertain. |
| Confirming abandonment of a turn | Once there is no active owner, you have verified all tool outcomes, and you have decided to abandon the previous delivery, call `await session.confirmAbandoned(requestId, originalInput)` on the original connection. Give a new application request a new ID. |

To recognize writes across connections or process restarts, supply `operations` at SDK initialization. In this example, `receipts` is the application’s persistent receipt store. **Deduplicate the write and its receipt in the application using the same business key.** The example assigns a stable key only to `save_review`. Each invocation of another tool runs independently. Define a key and lookup strategy for each additional write tool.

```js
import { randomUUID } from "node:crypto"

const operations = {
  key(name, input, identity) {
    if (name !== "save_review") return randomUUID()
    return JSON.stringify([
      identity.projectId, identity.sessionId, name, input.reviewId,
    ])
  },
  async lookup(name, key, identity) {
    return receipts.findResult(name, key, identity)
  },
}
```

`key` receives the tool name, JSON input, and `{ projectId, sessionId, requestId }`. Require a valid business ID in the input schema. Reusing a key for the same tool with different input raises a conflict. Return the confirmed JSON result from `lookup`. Return `undefined` if the outcome is still uncertain. A `null` result is valid. When lookup is configured, the SDK also attempts reconciliation before sending a new turn. Exactly-once execution of external operations requires cooperation from the application’s system of record.

## Storage

### Delete one conversation and reclaim space

Close all handles for that conversation, including in other workers. Resolve pending turns and tool writes first. There is no automatic expiry or bulk cleanup.

```ts
await session.close()
const result = await sdk.deleteSession(session.id)
const stats = await sdk.getStorageStats()
// During a maintenance window, after closing all sessions on this SDK
await sdk.vacuum()
```

- Deletion affects the current project only. It removes messages, archives, receipts, bindings, tool records and retry evidence. Reusing the ID starts fresh. A missing session returns `{ deleted: false, native: [] }`. A revision conflict aborts before native deletion.
- Native data stays by default. To also request deletion of current bindings, use `sdk.deleteSession(id, { deleteNative: true })` **instead of** the local-only call. Local deletion commits first. Check each `native` entry for `connectionId` and `status` (`deleted`, `unsupported`, `unavailable`, `denied` or `failed`). Native failures cannot roll back the local deletion. Retired bindings are excluded. [ACP](https://agentclientprotocol.com/protocol/v1/session-delete) permits soft deletion. [Codex](https://learn.chatgpt.com/docs/app-server) can permanently delete descendant threads too. No client files are edited directly.
- `sessionCount`, `messageCount` (effective messages) and `archiveCount` (history versions) cover this project. SQLite also reports logical `databaseBytes` and estimated `reclaimableBytes` from free pages across **all projects** in the database, excluding WAL and client data.
- SQLite reuses free pages. Manual `vacuum()` rebuilds the entire database and checkpoints the WAL. It blocks, needs temporary disk space and can fail if other processes are busy. Custom stores may implement `getStorageStats(projectId)` and `vacuum()`. Otherwise the SDK counts via list/get, omits byte metrics and rejects vacuum.

- Set `store: "data/interview.sqlite"` to use the built-in SQLite store. Relative paths resolve against the working directory at SDK initialization, independently of the session’s `workspace`. Ensure the parent directory exists and is writable. Protect the database as application data because it may contain original messages, tool inputs and outputs, and archives.
- Use `store: new MemorySessionStore()` for tests. The SDK treats the string `":memory:"` as a file path.
- To manage the store lifecycle yourself, pass your own `SqliteSessionStore` or `SessionStore` instance as `store`. Have the host release it after the SDK closes. This example lists sessions for one project with no active handles.

```js
import { SqliteSessionStore } from "agent-passage"

const store = new SqliteSessionStore("interview.sqlite")
try {
  for await (const info of store.list("interview-demo")) {
    console.log(info.key.sessionId, info.updatedAt, info.revision)
  }
} finally {
  store.close()
}
```

For a custom implementation, import `SessionStore`, `SessionKey`, `SessionState`, `SessionChanges`, `StoredSession`, and `SessionInfo` from the package root.

| Method | Return type and requirements |
| --- | --- |
| `create(key, initial)` | `Promise<StoredSession>`. Enforce unique session IDs within each project and report a conflict on duplicate creation. |
| `get(key)` | `Promise<StoredSession \| undefined>`. Return an independent snapshot. |
| `list(projectId)` | `AsyncIterable<SessionInfo>`. List only the specified project’s sessions. |
| `update(key, expectedRevision, changes)` | `Promise<StoredSession>`. Check the revision, apply the changes atomically, and increment the revision. |
| `delete(key, expectedRevision)` | `Promise<void>`. Conditionally delete local data. Close associated handles first. External agent clients manage their native records. |

`StoredSession` contains `key`, `revision`, and `state`. Isolate data by `{projectId, sessionId}`. Apply collection changes by ID, processing `deleteIds` before `upsert` and preserving entries outside the change set. Implement updates to both `metadata` and `historyVersion`. Use the exported `SessionStoreConflictError`, `SessionStoreNotFoundError`, `SessionStoreValidationError`, and `isSessionStoreConflict` to integrate with SDK conflict handling. See the contract tests in `tests/store.test.ts`.

## Extend the SDK with a backend

For a new ACP client, reuse the generic adapter. This example registers a new adapter kind on an existing SDK instance. Use the executable and arguments required by the client.

```js
import { createAcpAdapter } from "agent-passage"

const adapter = createAcpAdapter({
  kind: "my-agent",
  command: { executable: "my-agent", args: ["--acp"] },
  requestTimeoutMs: 90_000,
})
sdk.registerAgent(adapter)
sdk.registerConnection({ id: "local-agent", kind: adapter.kind })
```

An ACP launch command takes `executable` and `args`, with optional `env`. You can also provide a command resolver function. External MCP stdio server configurations use the `command` field. To configure launch options for built-in adapters, set `adapterOptions` on the connection. Codex accepts app-server options including `command`, `args`, `cwd`, and `env`. Declare only the access levels the adapter can enforce in `supportedAccess`.

For another protocol, implement `AgentAdapter` using the introductory echo example and the contract below. The echo example requests no specific workspace, model, or access level. A real implementation must return the values actually in effect in `effective`. If an explicitly requested value differs from the effective value, the SDK rejects delivery before sending.

| Interface | Required methods and behavior |
| --- | --- |
| `AgentAdapter` | Provide a unique `kind` and return a connection from `connect(config)`. |
| `AgentConnection` | Declare capabilities in `inspect()`, create a native session with `open(options)`, and release resources in `close()`. Implement `restore`, `listSessions`, and `readHistory` according to the declared capabilities. |
| `NativeSession` | Provide a stable `id`, accurate `effective` values, `run(input, host, signal)`, and `close()`. Yield `AgentEvent` values through async iteration and give an explicit termination reason. For example, emit `turn-end` with `stop` on success. |
| `NativeTurn` and `TurnHost` | Use `input.message` and the SDK-supplied `input.history`. Avoid appending old history a second time. Request permission through `host.requestPermission` and honor the cancellation signal. For external agents, use the SDK-injected MCP configuration for project tools. |

## Debugging and troubleshooting

| Interface | Available information |
| --- | --- |
| `session.query()` | Effective history and version for the application’s normal display |
| `session.debug.listSessions()` | An array of local session details for the current project |
| `session.debug.inspect()` | Effective messages, archived history in `versions`, `requests`, `toolExecutions`, `catalogSnapshots`, `compressionRecords`, and current effective `bindings` |
| `session.debug.readHistory(connectionId)` | The current binding’s `{ source, historyVersion, transcript }`. Pass the connection ID. The adapter must support native history, and the identity and permissions must still be valid. |
| `session.debug.compression(compressionId)` | The `record`, original `inputs`, and nested source IDs in `parentCompressionIds` |
| `session.debug.lineage(messageId)` | Compaction records associated with a message or summary |
| `session.debug.observeNativeCompaction(bindingId, nativeId, event)` | **Records** an observed native compaction event. Use it only for adapter diagnostics when you can reliably attribute the event. Calling it does not trigger compaction. |

1. **Unexpected context after resuming.** Check the local effective history first, then inspect the selected connection’s native ID and recovery evidence in `bindings`. Native history reads can fail if the binding has been retired, the client lacks replay support, or the session has switched.
2. **Missing tools.** Check registration scope, access level, name collisions, and catalog snapshots. `Missing session ... tool implementation` means the current SDK instance lacks an implementation registered for the original session. Even if the tool appears in the list, verify the actual execution receipt.
3. **Insufficient context window.** Shorten tool descriptions, limit result sizes, or compact a complete range of history. If the summary input itself is too large, select a smaller range or supply an existing summary.
4. **Investigating a model answer.** Debug data can contain original messages and tool arguments. Restrict access to authorized maintainers and redact sensitive data before filing a ticket.

## Verification

Run these commands in the SDK source repository. `npm test` covers protocol test doubles, a local HTTP model, storage, file and web tools, and installation in a standalone project. Live client tests are skipped by default. To check only packaging and installation, run `npx vitest run tests/acceptance.test.ts`.

```powershell
npm run typecheck
npm test
npm run build
```

Live integration tests require an installed, authorized client and may incur model charges. Use a separate PowerShell window if possible. Build first, then select one of `codebuddy`, `deepseek-harness`, `codex`, or `agy`.

```powershell
$env:AGENT_PASSAGE_LIVE = "1"
$env:AGENT_PASSAGE_CLIENT = "codebuddy"
npx vitest run tests/live-agents.test.ts
```

Omit `AGENT_PASSAGE_CLIENT` to probe all four clients in sequence. A separate agy test uses `AGENT_PASSAGE_LIVE_AGY=1`. For recorded live results and the remaining gaps in coverage, see the [verification record (Chinese)](docs/verification.md). Agents maintaining the SDK should read [AGENTS.md](https://github.com/shineai-dev/agent-passage/blob/main/AGENTS.md) at the repository root.

## Maintenance and license

Run `npm run verify` before committing changes. For version management and the GitHub Release draft workflow, see the [release guide (Chinese)](https://github.com/shineai-dev/agent-passage/blob/main/docs/releasing.md).

Copyright 2026 shineai-dev. Licensed under the [Apache License 2.0](LICENSE).
