# 为新服务接入 AgentPassage

[English](integration.md) · [SDK 参考](../README.zh-CN.md)

在可信的服务端进程、桌面应用主进程或 CLI 中运行 Node.js 22.19+ 和 ESM。凭据与 SDK 留在这一侧。浏览器通过经过身份验证的服务调用。

## 先确定职责

| 业务服务 | AgentPassage |
| --- | --- |
| 验证身份、检查每个会话的访问权，选择工作区和允许的后端 | 启动客户端并协商 ACP 或 Codex app-server，或通过 Pi 调用 API |
| 分配稳定的对话 ID，每次新操作前持久化请求 ID | 映射原生会话、记录交付状态并恢复历史 |
| 决定何时压缩、保留哪些消息及谁能授权操作 | 执行压缩、转接工具、传递流式回复并取消请求 |

服务启动时，按项目和信任边界创建 SDK 实例。指定私有可写目录和持久化数据库。会话键是 `(projectId, sessionId)`，应从已授权的业务记录中获取，不能只凭调用者传来的 ID 访问会话。重启和切换后端时保持会话 ID 稳定，每轮只发送新增内容。

## 用命令行运行一个小服务

将下面的 JavaScript 保存为 `service.mjs`。示例每次启动处理一个请求，方便验证重启续接。接入常驻服务时复用 SDK，每个请求调用一次 `ask`，传入与请求关联的取消信号。停机时先处理完在途请求，再关闭 SDK。

`--check` 创建本地数据并检查 SQLite，不启动客户端。可将 `PASSAGE_ROOT` 设为绝对路径来覆盖默认目录。`--agents` 启动本机客户端探测，不创建原生对话。示例关闭自动扫描，按需执行检测。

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

先安装并登录所选客户端，在临时工作区执行。以下命令会发送真实提示词，可能产生费用。第三条会把之前的历史交给另一个后端，确认允许共享后再运行。

```sh
node service.mjs codex note-42 req-1 "Our project is called Willow. Suggest a title."
node service.mjs codex note-42 req-2 "What is the project called?"
node service.mjs codebuddy note-42 req-3 "Suggest a shorter title for that project."
```

示例将流式预览写入标准错误，最终答案写入标准输出。界面应使用最终答案替换预览。按 Ctrl+C 请求取消。示例拒绝所有审批请求，因此需要审批的客户端可能无法执行 `get_limit`。拒绝审批不能保证所有原生操作都受沙箱限制。

## 接上业务逻辑

1. **后端选择器。** 用 `kind` 标识本机插件，界面展示 `displayName`。握手成功不能证明拥有推理权限。调用 `sdk.listModels(kind)`，若返回 `session-required`，等首轮真实对话后再调用 `session.listModels()`。将选中的模型通过 `model` 传给 `openSession`。使用 Pi 时在服务端配置凭据并按连接 ID 调用，见 [Pi 配置](../README.zh-CN.md#真实连接)。
2. **业务工具。** 共享工具注册在 `tools.project`，会话专属工具使用 `session.addTools`。每次执行都应核验当前用户权限。Pi 接收结构化函数，Agent 通过 MCP 调用工具。回复正文中的 JSON 只作为数据处理。见[工具与权限](../README.zh-CN.md#工具与权限)。
3. **可靠性。** 同一会话串行发送。响应丢失后，使用相同的输入、连接和请求 ID 重试。写入结果不明时先到外部系统核实。见[请求重试](../README.zh-CN.md#请求重试与副作用)。
4. **长对话。** 在空闲时从 `session.query()` 选择包含两端的区间。后端不能保证摘要会话只读时，传入现成摘要或自定义摘要函数。见[历史管理](../README.zh-CN.md#历史压缩和回退)。

## 删除业务记录时同步删除会话

校验删除权限，停止接收该会话的新请求，核实未决写入，并关闭各进程中的相关会话句柄。使用与对话时相同的项目和存储调用 SDK。

```js
const result = await sdk.deleteSession(id)
const stats = await sdk.getStorageStats()
```

`deleted: false` 表示会话已不存在。删除会清除历史归档和重试记录，已执行的外部操作不会撤销。如需同时请求原生删除，**首次调用时**使用 `sdk.deleteSession(id, { deleteNative: true })`，逐项检查 `result.native`。原生删除失败不会恢复本地数据。Codex 还可能永久删除子线程。

SDK 不自动清理。SQLite 会复用空闲页。如需缩小文件，请在维护窗口关闭所有会话后再执行 `await sdk.vacuum()`。该操作会重建所有项目共享的整个数据库。详见[存储和空间统计](../README.zh-CN.md#存储)。

## 接入验收清单

- [ ] 删除专用测试会话，确认记录已不存在且无关会话仍可打开。

- [ ] 运行两项检查，区分本地存储、客户端握手和真实推理。
- [ ] 重启后能找回 Willow。换用另一个对话 ID，检查历史相互隔离。
- [ ] 用完全相同的参数重试已完成请求，确认工具未重复产生副作用。
- [ ] 验证流式展示、取消、权限拒绝和授权后的业务工具调用，用测试回执确认执行结果。
- [ ] 若启用了后端切换和压缩，验证指定事实仍能延续。
- [ ] 停机后确认 SDK 管理的子进程已退出，日志中不含密钥和对话正文。
