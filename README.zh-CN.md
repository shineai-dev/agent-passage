# AgentPassage

[English](README.md) · **简体中文**

[![npm](https://img.shields.io/npm/v/agent-passage)](https://www.npmjs.com/package/agent-passage)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](https://www.apache.org/licenses/LICENSE-2.0)

**AgentPassage 是一个 Node.js SDK，把不同 AI Agent 的调用方式统一为一个 TypeScript 接口 `AgentSession`。**

[新服务接入指南](docs/integration.zh-CN.md) · [发现 Agent 和查询模型](#发现本机-agent-和查询模型)

打开会话时选择一个后端，之后业务代码统一用 `session.send()` 发送消息、`session.cancel()` 取消请求、`session.query()` 查询对话。

SDK 在应用进程内运行，通过 **Agent Client Protocol（ACP）** 对接 CodeBuddy、DeepSeek Harness 和 agy CLI，通过 **app-server** 对接 Codex。它负责启动客户端、收发协议消息，并统一处理流式回复和权限请求。

```text
你的应用
    │  sdk.openSession({ id, connection }) → session.send(message)
    ▼
AgentPassage
    ├── Agent Client Protocol (ACP) ── CodeBuddy · DeepSeek Harness · agy CLI
    ├── Codex app-server ───────────── Codex
    └── Pi ─────────────────────────── 直连模型 API
```

例如，先让 CodeBuddy 写一份方案，再让 Codex 在同一段对话里评审。应用只需保留会话 `id`，切换 `connection`，发出追问。AgentPassage 会分别维护每个后端的原生会话 ID，并按需补齐上下文。

每个 Agent 仍可使用自己的工具。如果还需要查询订单等业务能力，应用只需把 `lookupOrder` 注册一次为[项目工具](#注册业务工具)。SDK 通过 Model Context Protocol（MCP）把工具提供给 Agent，直连模型 API 时则使用函数调用。

## 快速开始

0.5.0 默认在后台启动本机客户端探测。若只想运行所选连接，请像下面这样关闭自动检测。

需要 Node.js 22.19 或更高版本，使用 ESM（`.mjs` 或项目配置 `"type": "module"`）。本包依赖 Node 文件系统、子进程和 `node:sqlite`，放在服务端、CLI 或桌面应用主进程使用。前端通过自己的服务调用。没有额外的常驻 HTTP 服务。

~~~sh
npm install agent-passage
~~~

在本机安装并登录 CodeBuddy 或 Codex，至少准备一个即可。将下面代码保存为 `chat.mjs`。每次运行只调用一个 Agent，可能产生费用。如果想先离线体验，可以直接运行[无密钥示例](#无密钥示例)。

~~~js
import { createAgentPassage } from "agent-passage";

const [connection, message] = process.argv.slice(2);
if (!connection || !message) throw new Error('用法：node chat.mjs <buddy|codex> "消息"');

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

在同一个目录里依次运行下面两条命令。如果只装了一个客户端，两次都使用它的连接名即可。

```sh
node chat.mjs buddy "用两句话写一份阅读应用的产品方案。"
node chat.mjs codex "刚才那份方案最大的风险是什么？"
```

第二次运行时，应用重新打开 `demo`，只传入追问。切换后端可能会把历史消息和工具结果发送给另一家服务商，请先确认有权分享这些数据。

`directory` 用于 Agent 数据或分组绑定。SDK 的 SQLite 数据库默认保存在工作目录的 `agent-passage.sqlite`，可用 `store` 指定其他路径。Codex 对话在客户端的专用分组里仍然可见。

### 按任务查找

| 你要做什么 | 从这里开始 |
| --- | --- |
| 安装后验证包能用 | [安装](#快速开始) · [无密钥示例](#无密钥示例) |
| 接本机 Agent 或模型 API | [真实连接](#真实连接) · [配置速查](#配置速查) · [会话目录](#原生会话目录和分组) |
| 管理一场长期对话 | [发送与取消](#发送与取消) · [续接与切换](#续接与切换) · [历史压缩和回退](#历史压缩和回退) |
| 接业务函数、文件和网页 | [工具与权限](#工具与权限) · [直连内置工具](#pi-直连的内置工具) · [联网搜索](#供应商托管的联网搜索) |
| 接数据库或新 Agent | [存储](#存储) · [扩展后端](#扩展后端) |
| 处理异常 | [请求重试与副作用](#请求重试与副作用) · [调试与排错](#调试与排错) · [验证](#验证) |

## 安装说明

本页介绍 0.5.0 的接口。请用 `npm ls agent-passage` 确认版本。使用本地安装包时可执行 `npm install ./agent-passage-0.5.0.tgz`。

**从源码构建**时，在 SDK 仓库根目录运行下列 PowerShell 命令。继续在同一窗口切换到应用目录执行 `npm install "$packagePath"`。安装包包含运行代码、声明文件、stdio 桥和文档。

```powershell
npm ci
npm run build
$archive = npm pack --json --pack-destination $env:TEMP | ConvertFrom-Json
$packagePath = Join-Path $env:TEMP $archive[0].filename
$packagePath
```

消费项目只从 `"agent-passage"` 包根导入。不要依赖 `src/` 或深层 `dist/` 路径。若应用还会二次打包，建议将该包保留为外部 Node 依赖，确保子进程能从磁盘加载 `dist/mcp/stdio.js`。

## 无密钥示例

在消费项目新建 `demo.mjs`，粘贴下方代码，运行 `node demo.mjs`。这个示例用一个回显适配器代替真实模型，不联网、不使用本机登录、不创建 SQLite 文件。它演示了自定义后端的最小实现、请求重试、切换连接、压缩和回退。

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
            yield { type: "text-delta", text: "收到 " + input.message };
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
  const result = await first.send("第一轮", { requestId: "r1" });
  const retry = await first.send("第一轮", { requestId: "r1" });
  assert.equal(retry.text, result.text);
  assert.equal((await first.query()).messages.length, 2);
  await first.close();

  const session = await sdk.openSession({ id: "interview-7", connection: "b" });
  await session.send("第二轮", { requestId: "r2" });
  const before = await session.query();
  assert.equal(before.messages.length, 4);

  const { compressionId } = await session.compactContext({
    fromMessageId: before.messages[0].id,
    toMessageId: before.messages[1].id,
    expectedHistoryVersion: before.historyVersion,
    summary: "第一轮已结束。",
  });
  const trace = await session.debug.compression(compressionId);
  assert.equal(trace.inputs.length, 2);

  const after = await session.query();
  await session.rebase({
    afterMessageId: compressionId,
    expectedHistoryVersion: after.historyVersion,
    operationId: "revise-2",
  });
  await session.send("第二轮修订版", { requestId: "r3" });
  const { messages } = await session.query();
  console.log(messages.map(m => m.text));
} finally {
  await sdk.close();
}
```

预期输出依次为「第一轮已结束。」「第二轮修订版」「收到 第二轮修订版」。回显示例只展示 SDK 生命周期。真实适配器还要把 `input.history` 交给后端，并正确处理权限、恢复和中止。

## 发现本机 Agent 和查询模型

SDK 初始化和注册本机插件时会在后台检测，可能启动已安装的 CLI 进程并创建适配器目录。纯 API 应用、隔离测试或只想手动检查时，传入 `autoDetect: false`。内置探测不会创建原生会话、发送提示词或读取客户端历史文件。客户端初始化时可能自行联网。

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

- `sdk.inspectConnection()` 检测所有支持自检的本机适配器，包括不可用的项。`sdk.inspectConnection("codex")` 检查单个 Agent 或显式连接 ID。同一目标并发检测复用任务，同时最多执行四项。`detectionTimeoutMs` 默认每项执行超时 15000 毫秒。
- `sdk.getAgents()` 只读内存中已完成的本机检测结果。可监听 `agent:detecting`、`agent:detected` 和 `agent:changed`，每次订阅返回取消订阅函数。
- `connected` 表示客户端初始化成功，`configured` 表示 Pi 在本地接受了连接配置。两者都不保证可以推理。认证状态可能为 `unknown`。失败状态有 `unavailable`、`auth-required`、`timeout` 和 `error`。未注册的 ID 会抛错。
- 使用默认设置时可以直接把本机插件的 `kind` 当作连接 ID。显式配置优先。Pi 需要显式配置，不参加本机发现。
- `sdk.listModels(id)` 和 `session.listModels()` 返回 `{ connectionId, status, models, source?, currentModelId?, defaultModelId? }`。Codex 读取客户端目录，Pi 使用本地目录或自定义端点的配置模型。列出模型不能证明账号有调用权限。
- ACP 通常通过活跃会话提供模型选项，可在首轮后查询该会话。没有匹配的活跃会话或缓存时，`session-required` 表示可显式调用 `sdk.listModels(id, { allowSessionCreation: true })`。此操作不发提示词，但关闭后仍可能在客户端留下原生会话。`refresh: true` 跳过 SDK 目录缓存。`unsupported`、`error` 和 `available` 空列表分别表示不支持、查询失败和查询成功但无模型。

使用 `kind` 标识插件，`displayName` 用于界面展示。SDK 导出 `CODEX_KIND`、`CODEBUDDY_KIND`、`DEEPSEEK_HARNESS_KIND`、`AGY_KIND` 和 `PI_KIND`。

新本机插件实现 `AgentPlugin`，提供唯一 `kind`、`detect({ config, signal })` 和 `connect(config)`。自检返回 `{ available, version?, authentication?, capabilities? }`，响应取消，释放资源，禁止输出凭据。标记 `type: "api"` 后不参与启动扫描。仅有 `kind` 和 `connect` 的旧适配器仍可通过显式连接使用。

## 真实连接

### 本机 Agent

安装并登录目标客户端，确保 SDK 所在的进程能够启动它。以下示例使用 CodeBuddy，保存为 `interview.mjs` 后运行 `node interview.mjs`。再次运行会续接同一业务会话并开始新一轮。真实调用可能产生费用。

```js
import { randomUUID } from "node:crypto";
import { createAgentPassage } from "agent-passage";

const sdk = createAgentPassage({
  directory: "~/.interview-demo",
  projectId: "interview-demo",
  store: "interview.sqlite",
  connections: [
    { id: "interviewer", kind: "codebuddy" },
    { id: "reviewer", kind: "codex" },
  ],
});
try {
  const session = await sdk.openSession({
    id: "interview-7",
    connection: "interviewer",
    workspace: process.cwd(),
  });
  const answer = await session.send("根据之前的讨论，问我一道新的面试题。", {
    requestId: randomUUID(),
    signal: AbortSignal.timeout(90_000),
    onPermissionRequest: () => "deny",
  });
  console.log(answer.text);
} finally {
  await sdk.close();
}
```

| `kind` | 通道和前提 | 已知边界 |
| --- | --- | --- |
| `codebuddy` | CodeBuddy Code，ACP | 实测工具、刷新、重开与原生回放。取消单独复测通过 |
| `deepseek-harness` | DeepSeek Harness，ACP。Windows 使用桌面宿主 | 验收环境缺少默认模型凭据，客户端未声明加载历史能力 |
| `agy` | agy CLI，ACP | 实测工具、刷新、重开、回放及取消。新增工具从后续轮次使用 |
| `codex` | Codex CLI，app-server stdio | 实测重开、活跃线程回放、工具、取消与显式只读协商 |
| `pi` | Pi AI SDK，模型 API | 由 SDK 组织有效历史和工具调用，使用供应商凭据 |

表中结果有版本和环境限制。三个内置 ACP 适配器在验收时均拒绝无法兑现的显式原生只读要求。请参阅[验证记录](docs/verification.md)。

### Pi 直连

把上例中的 `connections` 换成下方数组，并把 `openSession` 的 `connection` 改为 `"api"`。示例用兼容 Chat Completions 的自定义端点。环境变量由消费应用配置，`MODEL_BASE_URL` 应为协议基础地址，例如以 `/v1` 结尾，具体取决于供应商。

```js
const connections = [{
  id: "api",
  kind: "pi",
  provider: "my-gateway",
  api: "openai-completions",
  model: process.env.MODEL_ID,
  baseUrl: process.env.MODEL_BASE_URL,
  apiKeyEnv: "MODEL_API_KEY",
}];
```

使用 Pi 已收录的 provider 和模型时可以省略 `baseUrl`，协议必须与模型目录匹配。目录外模型需要指定 `baseUrl`，建议显式设置 `api`。只有支持函数调用的模型才能正常使用 SDK 工具。启用托管搜索还要满足下文的协议条件。

## 原生会话目录和分组

从 0.3.0 起，所有 `createAgentPassage` 调用都必须指定 `directory`。建议每个应用使用稳定、仅当前用户可写的目录，例如 `~/.interview-demo` 或 `~/.study-demo`。支持绝对路径、`~/` 和相对路径。相对路径在初始化时固定。原生 Agent 首次连接时按需创建子目录。

~~~js
import { createAgentPassage } from "agent-passage";

const sdk = createAgentPassage({
  directory: "~/.interview-demo",
  projectId: "interview-demo",
  nativeSessions: { mode: "auto", groupName: "AgentPassage" },
  connections: [
    { id: "review", kind: "codex" },
    { id: "coach", kind: "deepseek-harness" },
  ],
});
try {
  console.log(sdk.getNativeSessionPlan("review"));
  // { mode: "grouped", directory: ".../.interview-demo/codex", groupName: "AgentPassage" }
} finally {
  await sdk.close();
}
~~~

| 后端 | 默认策略 | 目录用途及边界 |
| --- | --- | --- |
| Codex | `grouped` | `codex/thread-section.sqlite` 记录原生 Section ID。保留原登录、配置和原生存储，线程在客户端仍可见。同目录重启会复用分组，用户改名后仍按 ID 识别。丢失映射或删除分组后会创建新组 |
| CodeBuddy | `isolated` | `codebuddy/` 为配置目录，保留用户主目录。原有插件和自定义设置可能不再加载 |
| DeepSeek Harness | `isolated` | `deepseek-harness/sessions.patch.yml` 指定 `sessions/`，保留原 Profile 和凭据路径。附件等其他数据可能共享 |
| agy | `isolated` | `agy/data/` 保存会话、索引和部分应用数据。登录可复用，原 MCP、插件和设置可能需要重新配置 |
| Pi / 未声明策略的自定义后端 | `shared` | Pi 没有本机 Agent 历史。自定义适配器维持自身行为，SDK 不为其承诺隔离 |

**升级时保留原来的 `store`。** `directory` 不移动 SDK 数据库、不更改文件工具工作区，也不会自动搬迁客户端已有会话。同一根目录内的同类连接共用一个子目录，`projectId` 不分隔原生目录。不同账号需要独立目录时使用不同的 SDK 实例。

省略 `nativeSessions` 即使用上表默认值。`groupName` 只影响新建分组。连接上的 `nativeSessionMode` 覆盖全局 `mode`。显式指定 `shared` 沿用客户端默认存储。指定后端不支持的 `isolated` 或 `grouped` 会报错。分组或目录配置失败时不会自动退回共享。`getNativeSessionPlan(id)` 只查询计划，不启动客户端，也不验证登录。独立目录不保证云端不可见，不提供操作系统级安全隔离。

自定义适配器可声明 `nativeSessionStrategy: "isolated"` 或 `"grouped"`，并在 `connect(config)` 中执行 `config.nativeSessions` 的策略。共享模式下该字段省略。SDK 负责解析路径，适配器负责让创建、恢复、读取与关闭使用同一个存储位置。直接使用底层适配器工厂时不经过 SDK 的自动策略。

## 配置速查

| 入口 | 字段和默认行为 |
| --- | --- |
| `createAgentPassage(options)` | 必填 `directory`。`projectId` 默认 `"default"`，`store` 默认当前目录的 `agent-passage.sqlite`。可选 `nativeSessions`、`connections`、`tools`、`getAccess`、`operations`、`summarize` |
| `sdk.registerAgent(adapter)` | 按唯一 `kind` 注册。内置五种已自动注册，重复注册会失败 |
| `sdk.registerConnection(config)` | `id` 和 `kind` 必填。可在初始化时批量提供。连接 ID 在该 SDK 实例内唯一。两种注册方法均返回 SDK |
| `sdk.openSession(options)` | 必填 `id` 和 `connection`。可选 `workspace`、`model`、`access`、`tools`、`mcpServers`。会话值优先于连接的同名工作区、模型和访问级别。返回的句柄可读 `id`、`connection` |
| `session.close()` | 中止本句柄的活动请求并释放相关资源，保留业务历史。后续重新打开 |
| `sdk.close()` | 关闭句柄、连接和 SDK 自建的数据库。终止应用时在 `finally` 中等待完成。自行传入的 Store 由调用方管理 |

**Pi 连接字段**可用导出的 `PiConnectionConfig` 做类型检查。通用的 `AgentConnectionConfig` 允许适配器扩展字段，不会在编译期阻止所有拼写错误。

| 配置 | 用途 |
| --- | --- |
| `provider`、`model`、`api`、`baseUrl` | 名称别名分别为 `providerId/providerName`、`modelId`、`protocol`、`endpoint`。不要同时给别名传不同值 |
| `apiKeyEnv`、`apiKey`、`headers` | 环境变量名或变量名数组、显式密钥、请求头。显式密钥优先。避免将密钥放入仓库或调试输出 |
| `maxToolSteps`、`webSearch` | 每轮工具续调上限默认 16，供应商搜索默认关闭 |
| `contextWindow`、`maxTokens` | 上下文预算和输出上限。SDK 在已知窗口时按序列化输入的 UTF-8 字节数加输出预留保守估计，可能早于真实 token 上限拒绝请求 |
| `reasoning`、`input` | 自定义模型的推理能力和输入模态声明。`input` 可含 `text`、`image`。当前公开 `send` 接收字符串 |

支持的 Pi 协议标识为 `openai-completions`、`openai-responses`、`openai-codex-responses`、`azure-openai-responses`、`anthropic-messages`、`google-generative-ai`、`google-vertex`、`bedrock-converse-stream`、`mistral-conversations` 和 `pi-messages`。凭据及功能支持随协议变化。

## 发送与取消

以下片段使用已打开的 `session` 或 `sdk`，放在关闭资源之前。每次新业务操作生成新请求 ID，需重试时从应用持久化记录取回同一个 ID。

```js
const controller = new AbortController();
const pending = session.send("请解释 src 目录中的会话恢复流程。", {
  requestId: "analysis-7-v1",
  signal: AbortSignal.any([controller.signal, AbortSignal.timeout(90_000)]),
  onEvent(event) {
    if (event.type === "text-delta") process.stdout.write(event.text);
    if (event.type === "tool-status") console.log(event.name, event.status);
  },
  onPermissionRequest: () => "deny",
});
// 用户点击停止时，调用 controller.abort() 或 session.cancel()。
const { text, events, requestId } = await pending;
```

- `send(text, options?)` 返回 `Promise<SendResult>`。`requestId` 省略时生成 UUID。使用结果的 `text` 作为最终回答，避免把流式文本和完整回答显示两次。
- `onEvent` 可异步执行。`text-delta` 追加，`final-text` 替换，`tool-status` 按 `toolCallId` 合并，`turn-end` 提供 `stopReason`。后端还可能发出 `history-message`、`native-compaction`。并非每种协议都会发出所有事件。回调应尽快返回。成功轮次的结束回调在结果持久化后执行，如果此时回调抛错，请使用原请求 ID 核实结果。
- 同一业务会话串行发送。等待当前 Promise 结束再发送、切换或改写历史。取消会使当前请求可能以异常结束，请在应用层处理；取消无法撤销已发生的工具写入。

## 续接与切换

| 标识 | 由谁维护 | 例子 |
| --- | --- | --- |
| `projectId` + `openSession.id` | 应用决定，Store 持久化 | `interview-demo` + `interview-7` |
| `connection.id` | 应用选择的后端配置 | `interviewer`、`reviewer` |
| 原生会话 ID | SDK 按连接保留当前有效绑定 | ACP Session、Codex Thread |
| `requestId` | 一次业务操作 | 同一次发送重试时保持不变 |

重启后使用相同 Store、项目和会话 ID，并重新注册连接与工具实现。切换时保留业务 ID，只换连接。

```js
const id = session.id;
await session.close();
const review = await sdk.openSession({
  id, connection: "reviewer", workspace: process.cwd(),
});
await review.send("基于已有面试记录，列出还需要追问的地方。");
await review.close();
```

SDK 根据有效回执和可核实的原生历史决定复用、恢复后补发缺失后缀，或建立新原生会话并发送完整有效历史。切回旧连接也会重新核对。应用不用自行拼接 messages。切换到新的后端可能把当前历史和工具结果发送给新的服务提供方，请先确认数据授权。

## 工具与权限

| 注册位置 | Pi 直连 | 外部 Agent |
| --- | --- | --- |
| `tools.builtin` | 与内置文件、网页工具合并 | 不转发 |
| `tools.project` | 作为原生函数工具提供 | 通过会话的 MCP stdio 桥提供 |
| 客户端原生工具 | 不适用 | 由客户端和权限策略决定 |

### 注册业务工具

`createAgentPassage({ directory, tools })` 影响该实例的所有会话。`openSession({ ..., tools })` 或 `await session.addTools(tools)` 只影响该业务会话。下例接入一个只读的项目工具，假定应用已打开 `session`。宿主从 SDK 传入的会话 ID 选择数据，避免让模型指定另一个用户的业务 ID。

```js
const scores = new Map([["interview-7", 7]]);
const getScore = {
  name: "get_score",
  description: "读取当前面试的评分",
  minimumAccess: "read",
  annotations: { readOnlyHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  execute(_input, invocation) {
    invocation.signal?.throwIfAborted();
    return { score: scores.get(invocation.sessionId) ?? null };
  },
};
await session.addTools({ project: [getScore] });
const answer = await session.send("请调用 get_score 说明本次面试得分。");
console.log(answer.text);
```

- TypeScript 中可将工具声明为 `const getScore: CatalogTool = ...`。参数是待校验的输入和 `{ sessionId, requestId, signal? }`。结果必须能安全序列化为 JSON，无内容时返回 `null`。写工具显式标记 `minimumAccess: "write"`，在业务函数里再次验证当前用户权限。
- 两个作用域分别合并，重名会拒绝整批注册。相同 SDK 实例内重新打开同 ID 时，会话级注册仍在，不要重复添加。进程重启后须在该会话重新提供先前记录的会话工具名称和实现。当前公开 API 支持追加，会话级工具没有动态删除接口。
- 当前轮固定使用开始时的工具快照。下一轮检查目录变化。Pi 生成新请求，MCP 尝试通知并等待列取，必要时重建。系统升级修改 SDK 级工具列表时，在新 SDK 实例使用新配置即可。只改函数内部代码不会改变公开定义哈希。
- 工具由原生函数调用或 MCP 触发。模型回答中的 JSON 始终作为文本交给应用。解析自己的业务报告时，不要据此执行工具。

### 授权分层

1. `access` 取 `"read-only"` 或 `"read-write"`。省略时 SDK 默认按只读筛选宿主工具，外部 Agent 仍受自身权限控制。需要原生沙箱时显式设置，无法协商会失败。只读模式仍可使用抓取网页的工具。
2. 初始化时可传 `getAccess(identity, requested)`，其中 identity 含 `projectId`、`sessionId`、`connectionId` 和可选 `workspace`。同步或异步返回可授予的访问级别，返回 `undefined` 撤销宿主访问。准备工具及执行时都会检查。它不能替代应用的用户认证或原生沙箱。
3. `send` 的 `onPermissionRequest(request)` 处理底层 Agent 发出的授权请求。读取 `requestId`、可选 `toolName`、`reason` 和协议附加信息，返回 `"allow"` 或 `"deny"`，也可返回 Promise。默认拒绝。只放行宿主明确认可的具体操作，并考虑客户端可能添加的 MCP 名称前缀。此回调不会自动拦截每一次业务工具执行。

### 额外的 MCP 服务

需要为支持 stdio MCP 的 ACP 客户端配置外部进程时，可在 `openSession` 提供下列参数。使用可信程序及绝对路径。AgentPassage 自建的项目工具桥无需手动启动。

```js
const mcpServers = [{
  name: "docs",
  command: process.execPath,
  args: ["/absolute/path/to/docs-server.mjs"],
  env: [{ name: "DOCS_MODE", value: "readonly" }],
}];
```

外部服务自行授权和执行，配置格式随适配器而异。Pi 直连不消费外部 MCP 服务列表，需要由宿主注册函数。

## Pi 直连的内置工具

打开 Pi 会话时指定绝对路径 `workspace`。模型通过原生工具调用传下表中的参数，应用只需调用 `session.send()`。文件路径相对工作区。默认开放四个文件读取工具和两个网页工具。只有显式授权 `access: "read-write"` 才会加入五个写工具。外部 Agent 仍使用各自的原生能力，这些内置工具不经 MCP 转发。

| 工具 | 示例参数及行为 |
| --- | --- |
| `list_directory` | `{path:"src"}` 列出一层目录 |
| `search_files` | `{path:"src", pattern:"**/*.ts"}` 在指定目录下按 glob 查找文件，返回工作区相对路径。旧参数 `query` 仍按字面内容搜索 |
| `search_content` | `{glob:"src/**/*.ts", pattern:"^export\\s+function", ignoreCase:true, limit:50}` 逐行匹配 RE2 正则，返回 `path`、从 1 开始的 `line` 及 `text`。不支持回溯引用和环视 |
| `read_file` | `{path:"src/app.ts", startLine:20, endLine:40}` 读取第 20 至 40 行，含首尾。也可使用旧的零基 `offset` 和 `limit`，两种模式不可混用 |
| `fetch_url` | `{url:"https://example.com/"}` 返回 UTF-8 原文、最终 URL、状态码、内容类型和字节数 |
| `extract_content` | 传 `{url}` 或 `{html}` 之一，静态提取 `title` 和 `text`，不执行网页脚本 |
| `write_file` | `{path:"notes.txt", content:"内容"}` 写入整个文件 |
| `edit_file` | `{path:"notes.txt", oldText:"原文", newText:"新文", replaceAll:false}` 按字面文本替换 |
| `move_file` | `{source:"a.txt", destination:"b.txt"}` 移动文件，不覆盖已有目标 |
| `delete_file` | `{path:"a.txt"}` 只删除文件 |
| `create_directory` | `{path:"notes/reviews"}` 创建目录 |

例如直接发送「在 src 下找所有 TypeScript 文件，搜索导出的函数声明，列出文件名和行号，再读第一个命中点前后各 10 行解释实现」。模型可依次调用 `search_files`、`search_content` 和 `read_file`。这些操作不要求本机安装 rg 或开放 Shell。

文件读取最多返回 256 KiB。每次搜索最多扫描 5000 个文件，默认返回 200 项，最多 500 项。内容搜索跳过大于 1 MiB 或包含空字节的文件，单行最多返回约 4 KiB。大仓库建议指定 `path` 缩小搜索范围并检查 `truncated`。同一进程内相同工作区的写操作串行执行，不提供跨进程锁。移动文件需要文件系统支持硬链接。

网页工具允许公网 HTTP(S) GET，只读模式也能发出网络请求。不要在 URL 中携带密钥。每次抓取限 10 秒、5 次跳转、256 KiB，不接受压缩响应。传入的 HTML 也限 256 KiB。网页内容应作为外部资料处理。若本地 DNS 将域名映射到保留地址，即使用户能在浏览器中访问，SDK 也会拒绝连接。

## 供应商托管的联网搜索

Pi 连接可以配置 `webSearch: true`。默认关闭，开启后可能产生供应商费用。它独立于上述两个网页工具，SDK 不运行本地搜索引擎，也不注册同名函数。摘要请求始终关闭此选项。

下面的 TypeScript 配置可替换真实连接示例中的连接数组。设置 `OPENAI_MODEL`、`OPENAI_API_KEY`，并用 `connection: "research"` 打开会话。模型需同时在 Pi 目录中且支持 Responses 联网搜索。

```ts
import type { PiConnectionConfig } from "agent-passage";

const model = process.env.OPENAI_MODEL;
if (!model) throw new Error("Missing OPENAI_MODEL");
const connections = [{
  id: "research", kind: "pi", provider: "openai",
  api: "openai-responses", model,
  apiKeyEnv: "OPENAI_API_KEY", webSearch: true,
}] satisfies PiConnectionConfig[];
```

| provider | Pi 的 api | 发给供应商的配置 |
| --- | --- | --- |
| [OpenAI](https://developers.openai.com/api/docs/guides/tools-web-search) `openai`、[xAI](https://docs.x.ai/developers/tools/web-search) `xai` | `openai-responses` | `tools` 追加 `web_search` |
| [Claude](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool) `anthropic` | `anthropic-messages` | `web_search_20250305`，名称为 `web_search` |
| [Gemini](https://ai.google.dev/gemini-api/docs/google-search) `google` | `google-generative-ai` | `googleSearch` 和 `includeServerSideToolInvocations`，限支持混合工具的 Gemini 3、4 系列 |
| [DeepSeek](https://api-docs.deepseek.com/guides/web_tools/) `deepseek` | `openai-completions` 或 `openai-responses` | `deepseek_web_search` |
| [百炼](https://help.aliyun.com/zh/model-studio/web-search) `dashscope`、`qwen`、`alibaba`、`alibaba-cn` | `openai-completions` 或 `openai-responses` | 前者 `enable_search: true`，后者 `web_search` |
| [Mistral](https://docs.mistral.ai/studio/agents/agent-tools/websearch) `mistral` | `mistral-conversations` | `web_search` |

自定义网关请提供 `baseUrl` 及对应的供应商和协议。仅兼容 OpenAI 格式不代表网关具备搜索能力。未列出的组合在启用搜索时会报错。具体模型、地区、账号权限及与函数调用的兼容性由供应商决定。模型自行决定是否搜索。本版返回 Pi 提供的回答文本，未统一各家搜索事件和结构化引用，不能用工具执行日志判断服务端是否搜索。需要展示来源时请先确认目标端点的引用要求及返回格式。

## 历史压缩和回退

`await session.query()` 返回 `{ historyVersion, messages }`。有效消息含 `id`、`role`、`text`、`sequence`、`turn`、`createdAt` 和可选 `requestId`。角色有 `system`、`user`、`assistant`、`tool`。一个轮次可包含多条工具证据，不能假定固定两条消息。

### 压缩一个区间

由应用识别业务边界。下例用一个已完成轮次示范，实际可以选取跨多次问答的起止 ID。区间前后的内容照常保留。

```js
const { historyVersion, messages } = await session.query();
const round = messages.filter(m => m.turn === 1);
if (round.length) {
  const result = await session.compactContext({
    fromMessageId: round[0].id,
    toMessageId: round.at(-1).id,
    expectedHistoryVersion: historyVersion,
    keepMessages: [round[0].id],
    summaryPrompt: "保留候选人的证据、技术薄弱点和待追问事项。",
  });
  const trace = await session.debug.compression(result.compressionId);
  console.log(result.historyVersion, trace.inputs.length);
}
```

- 起止 ID 都包含在区间内。`keepMessages` 指定区间内仍要保留原文的 ID。区间和保留列表都不得拆开工具调用与对应结果。
- 应用已有报告时传 `summary: reportText`，跳过模型生成。否则使用初始化时传入的 `summarize: async ({ messages, prompt, tools }) => ...`，返回非空字符串，`tools` 为空数组。未提供该函数时，SDK 请求独立只读会话，不注入宿主工具且拒绝授权。对无法兑现只读的客户端，请自行提供摘要或摘要函数。
- 内置摘要会把转义后的历史放进 `<conversation>` 标签，明确要求模型只做摘要。`summaryPrompt` 用于指定内容和格式。标签本身无法强制限制工具权限。
- 成功返回 `{ compressionId, historyVersion }`，摘要消息的 ID 即 `compressionId`。有效区间替换为摘要和按原顺序保留的原文。旧绑定被淘汰，连接下次发送时按新历史建立绑定。原文仍存在本地调试归档中，压缩不能用于永久删除数据。
- Agent 原生自动压缩由客户端控制。SDK 只能记录可观察事件，不能命令任意 ACP 精确压缩某个区间。业务主动压缩操作的是 SDK 有效历史。

### 修改之前的回答

先确定**要保留的最后一条消息**。例如要重新回答一道题，锚点用该题本身，不能用准备替换的旧回答。以下例子假定面试官的题目是最后一条需要保留的助手消息，`questionId`、`editId` 和 `newAnswer` 由应用提供。

```js
const beforeEdit = await session.query();
await session.rebase({
  afterMessageId: questionId,
  expectedHistoryVersion: beforeEdit.historyVersion,
  operationId: editId,
});
await session.send(newAnswer, { requestId: editId + "-answer" });
```

`rebase` 返回 `{ historyVersion }`。重复同一操作时复用原始参数和操作 ID。它能追溯当前摘要来源中的锚点，失效的后续历史退出有效上下文。重新发送要用新的请求 ID。外部数据库写入和文件变更不会被撤销。

两种改写都要求当前会话空闲且没有未决副作用。`historyVersion` 在压缩和回退时变化，普通对话追加不会为每轮生成新的历史版本。涉及并发业务判断时应在应用侧串行协调，不要把它当作逐次写入计数。

## 请求重试与副作用

| 状态或现象 | 应用怎么处理 |
| --- | --- |
| 已完成请求重试 | 保持项目、会话、连接、`requestId` 和原始文本一致。直接使用返回的已存结果，不依赖流回调重播 |
| 发送前失败 | 解决配置或权限问题，确认原请求未发送后用相同参数重试 |
| `TURN_PENDING` 或上一轮交付未确认 | 先看 `debug.inspect().requests`、工具记录及可用的原生历史。避免换 ID 重发同一操作 |
| `OPERATION_PENDING` 或写工具结果不明 | 查询真实业务系统。配置 `operations.lookup` 后调用 `await session.reconcileOperations()`。未确认时继续阻止重复操作 |
| 确认放弃一轮 | 仅在没有活跃所有者、已核实所有工具结果且决定放弃之前的交付后，使用原连接调用 `await session.confirmAbandoned(requestId, originalInput)`。新的业务请求使用新 ID |

需要跨连接或重启识别写入时，可在 SDK 初始化时注入 `operations`。下面的 `receipts` 是应用自己的持久化业务回执仓库。**写操作与回执应在业务侧按同一业务键去重**。示例只对 `save_review` 采用稳定键，其他工具每次独立执行，若还有其他写工具也需要分别设计键和回查逻辑。

```js
import { randomUUID } from "node:crypto";

const operations = {
  key(name, input, identity) {
    if (name !== "save_review") return randomUUID();
    return JSON.stringify([
      identity.projectId, identity.sessionId, name, input.reviewId,
    ]);
  },
  async lookup(name, key, identity) {
    return receipts.findResult(name, key, identity);
  },
};
```

`key` 接收工具名、JSON 输入和 `{ projectId, sessionId, requestId }`。请用 schema 强制要求有效的业务 ID。相同工具及键却传不同输入会报冲突。`lookup` 返回已确认的 JSON 结果，`undefined` 表示仍不确定，`null` 是有效结果。配置回查后，新一轮发送前也会尝试核实。SDK 无法替业务系统保证外部操作恰好执行一次。

## 存储

### 主动删除单个会话和回收空间

先关闭目标会话的所有句柄，包括其他进程中的句柄。先核实未确认的轮次和工具写入。没有自动过期或批量清理。

```ts
await session.close()
const result = await sdk.deleteSession(session.id)
const stats = await sdk.getStorageStats()
// 仅在维护窗口内，关闭当前 SDK 的所有会话后执行
await sdk.vacuum()
```

- 删除只影响当前项目下的指定会话，包括消息、归档、回执、绑定、工具记录和重试凭据。再次使用同一 ID 会从空会话开始。会话不存在时返回 `{ deleted: false, native: [] }`。版本冲突时终止操作，不触发原生删除。
- 默认保留原生数据。如需同时请求删除当前绑定，直接调用 `sdk.deleteSession(id, { deleteNative: true })`，不要先执行本地删除。本地删除先提交，再查看 `native` 中各项的 `connectionId` 和 `status`（`deleted`、`unsupported`、`unavailable`、`denied` 或 `failed`）。原生失败不会回滚本地删除。已淘汰的绑定不参与。[ACP](https://agentclientprotocol.com/protocol/v1/session-delete) 允许软删除，[Codex](https://learn.chatgpt.com/docs/app-server) 可能永久删除关联子线程。SDK 不直接操作客户端会话文件。
- `sessionCount`、`messageCount`（有效消息数）和 `archiveCount`（历史归档版本数）统计当前项目。SQLite 另返回整个数据库**所有项目**的逻辑大小 `databaseBytes` 和按空闲页估算的可回收字节 `reclaimableBytes`，不含 WAL 和客户端数据。
- SQLite 会复用空闲页。手动调用 `vacuum()` 会重建整个数据库并执行 WAL 检查点。操作会阻塞并需要临时磁盘空间，其他进程占用数据库时可能失败。自定义存储可选实现 `getStorageStats(projectId)` 和 `vacuum()`。未实现时 SDK 通过 list/get 统计数量，省略字节指标，拒绝回收操作。

- `store: "data/interview.sqlite"` 使用内置 SQLite。相对路径按 SDK 初始化时的工作目录解析，与会话 `workspace` 无关。确保父目录已存在且可写。数据库可能含原始消息、工具输入输出和归档，应按业务数据保护。
- `store: new MemorySessionStore()` 适合测试。不要用字符串 `":memory:"` 代替，它在 SDK 中按文件路径处理。
- 将自行构造的 `SqliteSessionStore` 或 `SessionStore` 实例传入 `store`，即可自行掌握生命周期。SDK 关闭后再由宿主释放它。下例在没有活动句柄时列出一个项目的会话。

```js
import { SqliteSessionStore } from "agent-passage";

const store = new SqliteSessionStore("interview.sqlite");
try {
  for await (const info of store.list("interview-demo")) {
    console.log(info.key.sessionId, info.updatedAt, info.revision);
  }
} finally {
  store.close();
}
```

自定义实现从包根导入 `SessionStore`、`SessionKey`、`SessionState`、`SessionChanges`、`StoredSession` 和 `SessionInfo`。接口要求如下。

| 方法 | 返回和约束 |
| --- | --- |
| `create(key, initial)` | `Promise<StoredSession>`，同一项目内 ID 唯一，重复创建报冲突 |
| `get(key)` | `Promise<StoredSession \| undefined>`，返回独立快照 |
| `list(projectId)` | `AsyncIterable<SessionInfo>`，仅列当前项目 |
| `update(key, expectedRevision, changes)` | `Promise<StoredSession>`，校验修订号、原子应用变更并递增修订号 |
| `delete(key, expectedRevision)` | `Promise<void>`，条件删除本地数据。先关闭关联句柄，外部 Agent 原生记录由客户端管理 |

`StoredSession` 含 `key`、`revision`、`state`。按 `{projectId, sessionId}` 隔离。集合变更按 ID 先 `deleteIds` 后 `upsert`，保留未涉及的数据。正确实现 `metadata` 和 `historyVersion` 更新。使用导出的 `SessionStoreConflictError`、`SessionStoreNotFoundError`、`SessionStoreValidationError` 和 `isSessionStoreConflict` 与 SDK 的冲突处理对齐。参考仓库 `tests/store.test.ts` 的契约测试。

## 扩展后端

支持 ACP 的新客户端可复用通用适配器。以下代码在已有 SDK 上注册新类型，实际命令和参数由客户端决定。

```js
import { createAcpAdapter } from "agent-passage";

const adapter = createAcpAdapter({
  kind: "my-agent",
  command: { executable: "my-agent", args: ["--acp"] },
  requestTimeoutMs: 90_000,
});
sdk.registerAgent(adapter);
sdk.registerConnection({ id: "local-agent", kind: adapter.kind });
```

ACP 启动命令使用 `executable` 和 `args`，可选 `env`。也可以提供命令解析函数。外部 stdio MCP 服务配置则使用 `command`。内置适配器可通过连接上的 `adapterOptions` 配置启动参数，Codex 使用 `command`、`args`、`cwd`、`env` 等 app-server 选项。只为确实支持的权限声明 `supportedAccess`。

对其他协议，实现 `AgentAdapter`，参考开头的回显示例和下表。回显示例没有请求任何特定工作区、模型或权限。真实实现要在 `effective` 中返回实际生效的值。显式请求与实际值不符时，SDK 会在发送前拒绝交付。

| 层级 | 必需方法和约束 |
| --- | --- |
| `AgentAdapter` | 唯一 `kind`，`connect(config)` 返回连接 |
| `AgentConnection` | `inspect()` 声明能力，`open(options)` 创建原生会话，`close()` 释放资源。按能力实现 `restore`、`listSessions`、`readHistory` |
| `NativeSession` | 提供稳定的 `id`、真实的 `effective`、`run(input, host, signal)` 和 `close()`。异步迭代输出 `AgentEvent`，明确终止原因，例如成功返回 `turn-end` 和 `stop` |
| `NativeTurn` 和 `TurnHost` | 使用 `input.message` 和 SDK 指定的 `input.history`，不自行重复拼接旧历史。通过 `host.requestPermission` 请求授权，遵守取消信号。外部 Agent 的项目工具使用 SDK 注入的 MCP 配置 |

## 调试与排错

| 接口 | 能查到什么 |
| --- | --- |
| `session.query()` | 应用日常显示的有效历史与版本 |
| `session.debug.listSessions()` | 当前项目的本地会话信息数组 |
| `session.debug.inspect()` | 有效消息、历史归档 `versions`、`requests`、`toolExecutions`、`catalogSnapshots`、`compressionRecords`、当前有效 `bindings` |
| `session.debug.readHistory(connectionId)` | 当前绑定的 `{ source, historyVersion, transcript }`。传连接 ID，要求适配器支持原生历史且身份和权限仍有效 |
| `session.debug.compression(compressionId)` | `record`、原文 `inputs`、嵌套来源 `parentCompressionIds` |
| `session.debug.lineage(messageId)` | 与消息或摘要有关联的压缩记录 |
| `session.debug.observeNativeCompaction(bindingId, nativeId, event)` | **写入**已观察到的原生压缩事件，仅用于有可靠归属的适配器诊断。它不会触发压缩 |

常见排查顺序：

1. **续接后上下文异常**。先查本地有效历史，再看 `bindings` 中所选连接的原生 ID 和恢复依据。绑定已经淘汰、客户端没有回放能力或会话发生切换时，原生读取可能失败。
2. **工具不可见**。检查作用域、访问级别、重名冲突及目录快照。`Missing session ... tool implementation` 表示本次 SDK 实例缺少原会话登记的实现。看到了工具列表仍需验证实际回执。
3. **窗口不足**。缩减工具描述、限制返回量或压缩一段完整历史。若摘要输入本身过大，选择更小区间或提供现成摘要。
4. **需要排查模型回答**。调试数据可包含原始消息和工具参数。仅向有权限的维护者开放，记录工单前先脱敏。

## 验证

以下命令在 SDK 源码仓库执行。`npm test` 包含协议替身、本地 HTTP 模型、Store、文件、网页和独立项目安装。真实客户端默认跳过。只验打包安装可运行 `npx vitest run tests/acceptance.test.ts`。

```powershell
npm run typecheck
npm test
npm run build
```

真实联调需要已安装、已授权的客户端，可能产生模型费用。建议使用独立 PowerShell 窗口。先构建，再选择一个 `codebuddy`、`deepseek-harness`、`codex` 或 `agy`。

```powershell
$env:AGENT_PASSAGE_LIVE = "1"
$env:AGENT_PASSAGE_CLIENT = "codebuddy"
npx vitest run tests/live-agents.test.ts
```

省略 `AGENT_PASSAGE_CLIENT` 时依次探测四个客户端。另有 `AGENT_PASSAGE_LIVE_AGY=1` 控制的独立 agy 测试。已取得的真实结果及未验证范围见[验证记录](docs/verification.md)。维护 SDK 的 Agent 请阅读[中文开发指南](https://github.com/shineai-dev/agent-passage/blob/main/AGENTS.zh-CN.md)。

## 维护与许可证

提交改动前运行 `npm run verify`。版本管理和 GitHub Release 草稿流程见[发布指南](https://github.com/shineai-dev/agent-passage/blob/main/docs/releasing.md)。

Copyright 2026 shineai-dev. 本项目采用 [Apache License 2.0](LICENSE)。
