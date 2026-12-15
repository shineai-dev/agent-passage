# Developing AgentPassage

**English** · [简体中文](AGENTS.zh-CN.md)

These instructions apply to the whole repository. Read this file before changing the SDK. If you only need to integrate the package, start with the [README](README.md).

## Scope and sources of truth

AgentPassage is a TypeScript ESM SDK embedded in Node.js applications. The application owns business workflows, credentials, tool implementations, authorization policy, and the choice of what to summarize. The SDK owns message history, backend execution, tool delivery, versioning, cancellation, and recovery. A single interview can use one local session throughout. Keep business concepts such as interview rounds and course chapters out of the core.

- Start at [the public exports](src/index.ts). Check the implementation and tests before relying on older examples. Call out discrepancies and update both READMEs and regression tests when public behavior changes.
- The [requirements](docs/requirements.md), [technical design](docs/technical-design.md), and [verification notes](docs/verification.md) are in Chinese. They cover product goals, design decisions, seven core scenarios, and the evidence behind client compatibility claims.
- Work within this SDK. Unless explicitly requested, leave consumer projects, npm publication, agent logins, and global configuration alone.

## Start here

Use Node.js 22.19 or later, npm, and the committed lockfile. Run `git status -sb` first. Preserve other people's changes. Run `npm ci` if dependencies are missing or the lockfile changed.

```sh
git status -sb
npm run typecheck
npx vitest run tests/recovery.test.ts tests/integration.test.ts --testTimeout=15000
npm test
npm run build
npm pack --dry-run
git diff --check
```

Pick focused tests for the change. Type checking covers only `src`. The default suite packs and installs the SDK into a temporary consumer and may need network access or a populated npm cache. There is no separate lint or format script. Never edit generated files in `dist/` or commit databases, logs, tarballs, credentials, `node_modules/`, or `.superpowers/`.

## Architecture and tests

Paths in the first column are relative to `src/`. Test names are relative to `tests/`. Braces group related files.

| Module | Responsibility | Start with |
| --- | --- | --- |
| `index.ts`, `sdk.ts` | Exports, registration, connection leases, session handles, sending, cancellation, shutdown, debug authorization | `sdk.test.ts`, `integration.test.ts` |
| `runtime.ts`, `session/tool-registration.ts` | Default adapters and tools, validation and atomic registration of session tools | `sdk-tool-registration-atomicity.test.ts` |
| `session/{turn,binding-journal,operations}.ts` | Request ownership, progress, delivery receipts, side effects and reconciliation | `turn.test.ts` |
| `session/{bindings,runtime-tools,permissions}.ts` | Reuse, restore or rebuild a binding, freeze the catalog per turn, authorize calls | `recovery.test.ts`, `integration.test.ts` |
| `session/{history,compaction,rebase}.ts`, `debug.ts` | Effective history, archives, summary lineage, native transcripts | `history.test.ts` |
| `store/{types,memory,sqlite}.ts` | Storage contract, transactions, memory and SQLite implementations | `store.test.ts` |
| `adapters/{types,process,acp}.ts` | Backend contract, JSON-RPC subprocesses, ACP sessions | `acp.test.ts` |
| `adapters/{codebuddy,deepseek-harness,agy,codex}.ts` | Launchers and protocol differences, including Codex app-server | `{acp,agy,codex}.test.ts` |
| `adapters/{native-storage,codex-section}.ts` | Native directory policies and persistent Codex group bindings | `native-storage.test.ts`, `codex.test.ts` |
| `api/{pi,server-search}.ts` | Pi models, streaming, structured tool calls, provider-hosted search | `{pi,server-search,research}.test.ts` |
| `tools/` | Registry merging, catalog hashes, validation, execution, file and web tools | `{catalog,filesystem,web}.test.ts` |
| `mcp/{host,stdio,server,sync}.ts` | Host and stdio bridge, invocation, catalog synchronization | `mcp.test.ts`, `acceptance.test.ts` |

```text
App → createAgentPassage → openSession → session.send
    ├─ TurnJournal ↔ SessionStore
    ├─ SessionTools → ToolRegistry → catalog snapshot
    ├─ prepareBinding → AgentConnection → NativeSession.run
    │   ├─ Pi → provider API → structured function calls
    │   └─ ACP or Codex → native tools + MCP stdio → host
    └─ BindingJournal → atomic commit of messages, operation evidence and receipts
```

Both paths validate, authorize, and record calls to host tools. Native agent tools and provider-hosted search run upstream. The SDK cannot observe or undo every upstream action.

## Design constraints

### Native sessions

Use client protocols such as ACP and Codex app-server for native session operations. Never scan, parse, or modify a client's session files or databases directly. Report unsupported capabilities when the protocol lacks them. SDK-owned history and group mappings remain available. See the [backlog](docs/backlog.md).

1. Require `directory` at SDK creation. Recommend a stable private root such as `~/.interview-demo`. Resolve it centrally and allocate `<directory>/<kind>` for agent data or a group binding. Never derive paths from connection IDs, models, or business input. Keep `workspace`, ACP `cwd`, `projectId`, and `store` independent.
2. For a new agent, verify that its native ID and history survive a process restart. Prefer a dedicated session store, then a separate configuration directory that retains login, then a native client group. Groups remain visible. Never simulate persistent isolation with ephemeral sessions, deletion, archiving, or changing the business workspace.
3. Codex uses a native Section. CodeBuddy gets its own configuration directory. DeepSeek Harness overrides only its session log path. agy uses a separate data directory. Never copy credentials, change global settings, or mutate the host environment. Document what is shared, including login, models, skills, MCP, memory, attachments, and indexes.
4. The SDK resolves the policy through `getNativeSessionPlan`. Adapters enforce it. Custom adapters may declare `nativeSessionStrategy` and consume `config.nativeSessions` in `connect`. Fail explicitly on unsupported requests. Apply the same policy to normal turns, recovery, rebuilds, independent summaries, and debug reads. Recheck binding identity when storage or mode changes.
5. Test reopening in the same directory, isolation across directories, visibility in the default client, unchanged workspace, and login reuse separately. Verify actual history beyond the returned ID. Review `sdk.ts`, `adapters/native-storage.ts`, and `adapters/codex-section.ts`, run the storage and protocol suites, and update the READMEs and technical design.

### Session identity and delivery

1. The local key is `(projectId, sessionId)`. Bind native sessions by `connection.id`. The `kind` selects an adapter. Switching connections preserves one business history.
2. `openSession` returns a local handle. Native creation can wait until the first send. Validate request identity against the session, request ID, connection, and original input. Return stored results for completed retries and reject reuse with changed input or connection.
3. Serialize writing turns per session across handles and processes. Preserve store revision checks, request leases, and heartbeats. Commit success and release ownership before calling `turn-end`. Clean up sessions, bridges, processes, listeners, and leases even if opening races with shutdown.
4. Record sent, acknowledged, and completed states separately. Replay only the missing suffix when continuous receipts or a verified native prefix justify it. A matching ID, equal message counts, or a successful restore RPC alone cannot establish continuity. Reconcile uncertain writes and unacknowledged sends before retrying. Rebuild from effective history when evidence contradicts the binding.
5. Use `revision` for conditional store updates and `historyVersion` for effective history. Make related messages, bindings, archives, and metadata visible atomically. Custom stores must support deletion followed by upsert of the same ID within one batch.

### Tools and permissions

- Merge SDK and session registrations separately for `builtin` and `project`. Reject name collisions. Validate the full batch before persistence and install in-memory handlers only after commit. Store serializable records and definitions. Report missing handlers after restart.
- Pi receives both catalogs. Native agents get only project tools over the SDK's MCP bridge. Execute only structured calls. Treat assistant prose, JSON containing `tool_calls`, and replayed tool evidence as data.
- Freeze one catalog per turn. Hash public definitions and effective permissions. Distinguish the intended catalog, notification, completed listing, and successful execution. Reconnect or rebuild if refresh fails. Late calls cannot inherit previous grants.
- Declare writes with `minimumAccess: "write"`. Recheck schemas, permissions, session, and turn at execution. Deny unknown requests. Omitting `access` filters host tools to read-only by default. Native sandbox guarantees require explicit negotiation and verification.
- Persist pending effects before execution. Reconcile lost receipts through host `lookup` before retrying. Keep distinct Pi call IDs separate even when arguments match. Failed reads must never leave pending writes.
- Contain filesystem operations in the real workspace. Test relative paths, traversal, links, concurrency, cancellation, and limits. Validate every web redirect and pin the connection address. Preserve reserved-address, TLS, redirect, and timeout safeguards in tests.
- Pi `webSearch` defaults off. Match both provider and API. A compatible endpoint alone does not establish support. Disable hosted search during summarization. Keep credentials, authorization headers, and real conversations out of tests, logs, and commits.

### History changes

- Compact or rebase only while idle with no unresolved operations. Ranges include both endpoints. Keep selected messages within the range and pair tool calls with results. Generate default summaries in an independent read-only session with no host tools. Preserve current history on generation or commit failure.
- Archive previous versions and retire stale bindings on success. Prevent old native IDs from taking over. Expose originals and summary lineage only through debug paths. Rebuild from effective history without resending archived originals.
- Preserve the rebase anchor and expand summaries crossing it when needed. Check operation IDs and expected versions. Rebase cannot undo external writes. Track native auto-compaction separately when observable. An absent event proves nothing about upstream behavior.

## Extending the SDK

Implement local discovery through `AgentPlugin.kind` and `detect({config, signal})`. Keep client-specific logic in adapters. Respect aborts, close temporary processes, and never infer login from a handshake. Discovery must not send prompts or create sessions. Only explicit `allowSessionCreation` permits model listing to open a session. Mark API plugins with `type: "api"`. Use `autoDetect: false` in offline tests unless all detected clients are fixtures. Cover discovery in `tests/discovery.test.ts`.

| Change | Implementation and verification |
| --- | --- |
| Agent | Prefer `createAcpAdapter`. For other protocols implement `AgentAdapter → AgentConnection → NativeSession`. Advertise verified capabilities only. Test termination, cancellation, failure, and recovery with `tests/fixtures/`. Register built-ins in `runtime.ts` and export through `index.ts` when needed. |
| Tool | Define schema, access, output limits, and cancellation in `src/tools/`. Register in `runtime.ts`. Test read-only and write modes, conflicts, session isolation, catalog changes, and Pi result delivery. Keep domain tools in the app. |
| Search provider | Check the official wire protocol and Pi serialization. Use a local HTTP endpoint to verify the outgoing body, coexistence with functions, unsupported combinations, and disabled search during summarization. |
| Store | Update contract tests first. Run both backends against existing data, project isolation, conflicts, rollback, reopening, and deletion. |
| Public API or packaging | Update types, exports, both READMEs, and independent installation tests. Check declarations and `dist/mcp/stdio.js` in the tarball. Consumers must work without source paths. |

## Coding and delivery

- Keep strict TypeScript, NodeNext, and ESM. Use `.js` for relative imports and `import type` for types. Validate external data from `unknown`. Handle missing fields and out-of-bounds access. Avoid broad assertions or disabling compiler checks.
- Match nearby naming, double quotes, and indentation. Keep protocol details in adapters, runtime state in session modules, and persistence in stores. Explain non-obvious decisions in comments.
- Keep `README.md` and `AGENTS.md` in English. Update `README.zh-CN.md` and `AGENTS.zh-CN.md` alongside their English counterparts, including examples and links. Use English filenames for other documents. Existing design and verification records are in Chinese.
- Reproduce bugs in tests before fixing them. Use temporary workspaces, synthetic data, and isolated databases. Drive race tests with observable events or synchronization points.
- For session changes cover normal turns, continuation, range compaction, A → B → A switching, tool changes, native compaction, and application rebase. Check cancellation, revoked access, context limits, process exit, and unresolved side effects.
- Run live tests only with authorized clients. They can incur charges or write local history. Follow [Verification](README.md#verification). Report unit, simulated protocol, installed consumer, and live results separately. State what remains unverified. Discovery alone does not demonstrate tool execution.
