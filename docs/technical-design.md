# AgentPassage 首版技术设计

2026-12-03 · 已审阅，作为首版实施依据。产品范围见[原始需求](requirements.md)，开发顺序与验证方式见[实施计划](superpowers/plans/2026-12-03-agent-passage-v1.md)。下文的方法名和默认并发行为是本次设计建议。

## 原生会话存储与分组（0.3.0）

全局入口要求应用提供 `directory`。用户目录前缀 `~/` 在创建 SDK 时展开，相对路径以当时的工作目录为基准。推荐 `~/.应用名`，每个 Agent 按 `kind` 获得一个固定子目录。应用需要隔离不同账号或业务时分别指定根目录。SDK 业务数据库与原生目录独立配置。

默认 `auto` 选择适配器已验证的持久化方式。Codex 共享登录和原生历史，用 `codex/thread-section.sqlite` 保存分组 ID。创建或恢复线程时按 ID 分页检查，必要时新建分组并移动线程。名称只在创建时使用，不能按同名认领其他分组。原生 RPC 和本地 SQLite 之间没有分布式事务，进程中断可能遗留空组或未归组线程。

CodeBuddy 只设置子进程的 `CODEBUDDY_CONFIG_DIR`。DeepSeek Harness 通过 `--patch` 只替换 `session-persistence-jsonl.config.root`。agy 的 `--gemini-dir` 指向专属子目录，`--app-data-dir` 传相对名称 `data`。禁止改变真实工作区或复制认证数据。隔离不保证附件、账号、长期记忆、云端同步和日志完全分离。

所有后续 Agent 都要评估上述取舍并记录能力。分组和独立存储是不同的保证。显式要求不可满足时直接报错。连接策略随连接身份参与绑定核对，主对话、跨后端恢复、重建、摘要和调试读取使用同一配置。切换目录不会迁移原生会话，SDK 仍按已有恢复规则处理有效历史和未决操作。使用者可显式选择 `shared`，保留默认客户端存储。

## 应用怎样调用

Node.js 应用在启动时建立 SDK 并注册连接。可选的 `tools` 配置接收两组工具：`builtin` 向 SDK 自带的基础工具列表追加工具，`project` 注册业务工具。打开会话时可以用相同结构补充该会话专用的工具。示例中的函数和工作区由宿主应用提供。

```ts
const sdk = createAgentPassage({
  directory: "~/.interviewall",
  store: "interviews.sqlite",
  connections,
  tools: { builtin: [searchPdf], project: [getJobDescription] },
})
const session = await sdk.openSession({
  id: interviewId,
  connection: "my-codebuddy",
  workspace,
  access: "read-only",
  tools: { project: [getRoundScore] },
})

const result = await session.send("根据简历出三道追问。", {
  requestId: attemptId,
  signal,
  onEvent: showProgress,
})
```

同一本地 ID 可以用另一连接打开。每个句柄绑定自己的连接，发送时以本次选中的连接为准。SDK 提供 SQLite 默认存储，支持内存和调用方注入。调用方可以省略请求 ID，由 SDK 生成；需要在应用重启后安全重试时，应复用调用方保存的 ID。

## 一个会话运行时，两条执行路径

会话运行时拥有业务消息 ID、顺序、历史版本、请求状态、压缩和绑定。它根据连接配置选择执行路径。应用始终收到统一的文本、工具状态、权限请求和轮次结果。

| 执行路径 | 谁决定下一步 | 项目工具如何完成 |
| --- | --- | --- |
| CodeBuddy、DeepSeek Harness、Codex、agy CLI | Agent 在自己的原生会话内运行。适配器负责消息、通知、许可和取消的协议映射 | Agent 连接 SDK 提供的 MCP server，调用注册工具并在同一轮接收结果 |
| 自定义模型 API | SDK 用 Pi AI SDK 发起模型请求，处理原生工具事件，直到生成最终回答 | SDK 执行同一项目工具，将工具结果按调用 ID 发回模型。直连 API 还可使用 SDK 的基础文件工具 |

采用公共运行时，可以让四种 Agent 共用持久化、压缩和恢复逻辑。若每个后端各自拥有业务历史，跨后端切换和调试都需要另行对账。会话逻辑与 Agent 协议适配分开，同时保留现有 LearnAll 对接代码中可复用的进程管理和协议处理。[现有连接工厂](../../learnall/packages/ai/src/conversation-connection.ts) · [Pi AI SDK](https://github.com/earendil-works/pi/tree/main/packages/ai)

## 四种 Agent 实现同一个扩展接口

一个适配器描述一种 Agent，一个连接描述该 Agent 的某个配置实例。两个连接即使都使用 CodeBuddy，也可以有不同的账号、进程和授权范围。运行时按连接 ID 和配置身份查找原生绑定。

```ts
interface AgentAdapter {
  kind: string
  connect(config: AgentConnectionConfig): Promise<AgentConnection>
}

interface AgentConnection {
  inspect(): Promise<AgentCapabilities>
  open(options: NativeSessionOptions): Promise<NativeSession>
  restore?(id: string, options: NativeSessionOptions): Promise<NativeSession>
  listSessions?(): Promise<NativeSessionInfo[]>
  readHistory?(id: string): Promise<NativeTranscript>
  close(): Promise<void>
}

interface NativeSession {
  id: string
  effective: SessionCapabilities
  run(input: NativeTurn, host: TurnHost, signal: AbortSignal): AsyncIterable<AgentEvent>
  close(): Promise<void>
}
```

`inspect` 报告模型选择方式、MCP 接入方式、可执行的权限边界和可用的恢复、读取能力。能力可随登录账号、客户端版本和配置变化。打开会话后以协商结果为准。`NativeSessionOptions` 携带工作区、请求的模型和权限、工具端点。`NativeTurn` 携带本轮消息与可选的历史补发材料。`TurnHost` 承接权限回调，`AbortSignal` 由适配器翻译为原生取消并报告可观察的终态。`close` 释放 SDK 拥有的句柄和进程，原生数据删除另有生命周期。

| 内置适配器 | 协议入口 | 联调重点 |
| --- | --- | --- |
| CodeBuddy | CodeBuddy Code 的 ACP 模式，现有入口为 `--acp` | 确认 MCP 项目工具、会话恢复、模型选择以及取消后的事件归属 |
| DeepSeek Harness | DSH 的 ACP 入口，复用既有客户端命令解析 | 确认 MCP 注入、会话工作目录、恢复能力和实际模型；DSH 进程路径与 Pi 直连路径分别验收 |
| Codex | 原生 app-server 映射到公共契约，以 thread 表示原生 session，以 turn 表示本轮调用 | 核实目标版本能为该连接配置隔离的 MCP server；验证 thread 恢复、turn 中断和审批回调 |
| agy CLI | 本机已授权的 `agy acp` | 验证目标版本的 MCP 接入方式。已有 agy-cli 参考实现使用 `--ide-mcp-port`；专有处理收在适配器内。复用允许的原生工具，并验证项目工具回传 |

四者均由同一注册表装配。外部应用通过 `sdk.registerAgent(adapter)` 注册新类型，再在连接配置里引用其 `kind`。重复类型标识报错。普通 ACP Agent 可从 SDK 提供的 ACP 适配器工厂创建，传入启动命令和必要的能力差异。不同协议也可以独立实现接口。新增第五种 Agent 的验收标准是无须修改核心分派、业务存储或压缩逻辑。发布支持清单以记录过客户端版本的真实联调为准。[LearnAll 启动入口](../../learnall/packages/ai/src/agent-command.ts) · [Codex 现有协议实现](../../learnall/packages/ai/src/codex.ts) · [Codex app-server 文档](https://developers.openai.com/codex/app-server) · [agy-cli 运行时分析](../../../learning/magpie/K8-agy-cli运行时.md)

以使用方添加一个标准 ACP 客户端为例，适配器类型与可选用的连接实例分别注册。命令和参数取自应用配置。

```ts
sdk.registerAgent(createAcpAdapter({
  kind: "team-agent",
  command: agentExecutable,
  args: ["acp"],
}))
sdk.registerConnection({ id: "team-local", kind: "team-agent" })
const session = await sdk.openSession({ id: interviewId, connection: "team-local", workspace })
```

每个适配器的 `open` 和 `restore` 都通过 `effective` 返回本次协商的工作区、可强制执行的授权范围和可用项目工具。运行时在首次发送前核对这些结果；必需能力缺失或无法确认时返回能力不匹配错误。

## 工具和权限

### 注册范围与实际可用工具

| 类别 | SDK 初始化 | 打开 session 或稍后追加 | 送达后端 |
| --- | --- | --- | --- |
| `builtin` 基础工具 | 在 SDK 自带列表上追加，比如搜索 PDF | 只为本会话追加，比如解析附件表格 | 直连 API 的原生工具列表。Agent 自带的基础能力由其适配器和授权配置管理 |
| `project` 项目工具 | 当前项目通用，比如读取岗位描述 | 当前会话专用，比如查询本轮评分 | 直连 API 原生工具列表，以及该 Agent 会话的 MCP server |

会话打开后也可调用 `session.addTools({ builtin: [readSheet], project: [getRoundNotes] })`。两个字段都可省略其一。注册按项目 ID 和本地 session ID 隔离，同一会话切换连接时根据新后端重新选取工具。每轮开始时，运行时合并“SDK 自带与 SDK 配置的基础工具 + session 基础工具”和“SDK 项目工具 + session 项目工具”，再按上表选取并核验权限。注册本身不授予文件写入等额外权限。

建议按工具公开名称检查冲突。两个来源若会在同一 SDK 管理的工具目录中提供同名处理函数，整批注册报错，保留原列表。每轮使用启动时的工具列表快照；运行中新增的工具从下一轮可见。Agent 适配器负责刷新 MCP 工具目录，若只能在建会话时发现工具，则在下一轮前重新绑定并同步有效历史。SDK 的 Store 可记录使用过的工具标识，函数实现由宿主在进程启动和会话恢复时重新提供。

每项工具包含稳定名称、说明、参数模式和处理函数。项目工具在宿主进程注册，由同一执行入口检查参数、项目身份、会话授权和取消状态。MCP 的 `tools/list` 只返回该会话可用工具，`tools/call` 再次核验授权。stdio 桥接进程可通过限定会话的本地通道调用宿主函数；其他传输按适配器能力配置。工具结果沿原调用返回。Agent 的工具状态通知只供观测，收到通知不会再执行一次。普通回答即使包含完整的工具 JSON 示例，也原样交给业务。

直连路径从 Pi 接收原生调用，用相同执行入口运行工具。Agent 路径优先使用 Agent 自带的基础工具，项目工具走 MCP。若目标版本无法提供应用要求的工具或强制只读范围，应在运行前提示能力不满足。可交互的权限请求交由 SDK 策略或宿主回调决定；取消时结束待处理授权。历史交接材料中的工具记录不触发授权或执行。[ACP 的 MCP 接入](https://agentclientprotocol.com/protocol/v1/session-setup#mcp-servers)

MCP 调用还需要归属于发起它的轮次。优先使用适配器可验证的原生轮次标识，或由桥接端隔离的调用通道。仅能按会话通信的后端，取消后须等待原轮次和通道彻底结束，或隔离旧通道后才开始下一轮。验收时让 A 轮取消后的迟到写请求与 B 轮重叠，A 的请求应执行零次。

### 系统升级后已有会话如何取得工具

会话继承当前运行时注册的 SDK 和项目工具。Store 记录会话专属工具的标识与授权配置，处理函数由新版宿主注册或在恢复时提供。每轮发送前重新合并有效工具目录。休眠会话在下次打开并发送时处理，已打开的会话在新版运行时接管后的下一轮处理；无须遍历所有会话。正在执行的旧轮次沿用原工具快照，若因升级中断则进入已有的取消与恢复流程。

直连 API 在下一次请求中携带合并后的工具。Agent 适配器只检查该会话实际通过 MCP 暴露的目录是否变化：单纯新增 API 基础工具无需触动 Agent 绑定。建议以工具名、公开描述、参数模式及可见范围生成目录标识，记录原生绑定已同步的标识。目录变化时优先刷新；后端只在建会话时发现工具，则用有效历史建立新绑定。本地 session ID 和压缩版本沿用原值。发送前若无法兑现要求的工具集，返回可诊断错误。

合并仍执行同名检查：若新版项目新增的工具与某个旧会话的专属工具同名，该会话在发送前收到含冲突名称和来源的错误，其余会话正常继续。新增工具按已有授权判断可见性，并在执行时再次校验权限。

### 工具列表怎样存、怎样比较

1. **保存不可变快照。** 合并 SDK 级与 session 级工具、应用授权并完成后端映射后，对实际要发送的公开工具定义建立快照。API 保存发给 Pi 的工具表，MCP 保存 SDK 的 server 对当前连接公开的工具表。键包括项目、目录类型和内容摘要 `catalogId`。相同目录只需保存一次，每轮关联它使用的快照。Store 保留公开定义以支持逐项对照，处理函数、凭据和工具执行结果不进入快照。
2. **按公开定义比较。** 以公开工具名排序，对每个定义的 JSON 对象键作稳定排序，保留数组顺序，再计算 SHA-256。名称、描述、输入或输出 schema、注解及后端实际公开的其他字段均参与比较。注册顺序或对象键顺序改变会得到相同 ID。按名称比较新旧快照即可得到新增、移除、同名定义变更；仅替换宿主处理函数且公开定义相同，下一轮使用新版实现，无须通知 Agent 重读目录。权限变更立即作用于执行校验；只有目录的可见内容改变时才触发重列。
3. **每轮核对，跨重启生效。** 注册变化可让活动会话的目录缓存失效；打开或恢复会话以及进入新一轮时，从当前注册和授权重新计算。API 将本轮目标快照随请求发出。MCP 将目标快照与该原生绑定、该 MCP 连接上次列取的快照比较。新连接、连接重建或旧数据没有基线时，按首次发现处理。系统升级无需依赖上一进程发过变更事件。
4. **按连接记录同步进度。** 保存目标 `targetCatalogId`、已通知版本和最近完整列取的 `lastListedCatalogId`。每次发布附带递增序号，并区分重连前后的连接实例。通知成功只推进通知状态。桥接端处理 `tools/list` 时锁定本次返回的快照；分页时固定同一版本，最后一页成功写回后才能记录完整列取。适配器若能从客户端查询到等价的完整目录，也可记录该证据。旧连接或旧发布的迟到响应不能覆盖更新的同步状态。这里的“已列取”表示目录交付，模型能否使用由后端集成验收验证。
5. **调试与恢复。** 开发者可按 session、轮次和连接查出当时的目录、与上一版的差异，以及当前停在等待列取、已列取还是刷新失败。若本轮所需目录未能交付，使用适配器支持的刷新或重建路径；等待须有界，失败时返回具体工具和目标版本。这些版本只描述工具目录，更新它们不会触发对话压缩或改写会话历史。

例如，v1 已向 Agent 提供 `getJobDescription`。v2 新增项目工具 `getRoundScore`，同时给 API 的基础列表增加 `searchPdf`。已有会话下一轮会看到 API 快照新增两项，MCP 快照只新增 `getRoundScore`。若 Agent 仍使用旧目录，调试接口可以展示缺少哪一项以及是否观察到新的列取请求。

### 四种 Agent 读取 MCP 工具目录的时机

2026-12-03 调研，范围为同一个 MCP server 增加项目工具。一次目录更新涉及三个可分别观察的动作：Agent 发出 `tools/list`、server 返回新目录、模型在某次推理中实际获得并使用新工具。工具按需加载时，目录发现还可能先于完整定义加载。

| Agent | 首次发现与更新行为 | 证据范围 |
| --- | --- | --- |
| CodeBuddy Code | 本机 2.188.1 在 ACP 创建会话、尚未发 prompt 时已连接测试 server 并列出工具；同一连接收到 `notifications/tools/list_changed` 后再次列出工具 | 实际 ACP 与 stdio MCP 消息。CLI 另有 ToolSearch 按需加载机制。[CLI 工具文档](https://www.codebuddy.cn/docs/cli/mcp) |
| DeepSeek Harness | 本机桌面版 0.2.2.0 的 ACP 客户端同样在首个 prompt 前列出工具，变更通知后再次列出。上游实现把 session 的 MCP server 挂入该 Agent 作用域，刷新失败可保留原目录 | 实际协议消息及[会话挂载实现](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/src/session.ts)、[MCP 客户端说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md) |
| Codex | 普通 MCP server 的目录可缓存，stdio 启动支持延迟加载。开启 `mcp_tool_list_changed` 后，通知改变目录版本，后续读取工具目录时重新列取。本机 0.173.0-alpha.4.1 的 `codex features list` 显示该开关关闭、延迟启动开启 | 本机配置与[上游目录管理源码](https://github.com/openai/codex/blob/main/codex-rs/codex-mcp/src/connection_manager.rs)。当前配置下的其他刷新路径需联调 |
| agy CLI | Magpie 的 agy-cli 桥接实现会通知 agy，并等待 agy 重新列取目录。其记录表明 agy 会按当前 ACP prompt 开始前的工具集校验调用，中途新增工具可在同一 session 的下一次 prompt 中使用 | 依据[桥接实现](../../magpie-plugins/packages/agy-cli/index.mjs)和[K8 工具增长分析](../../../learning/magpie/K8-agy-cli运行时.md)，属特定版本和 IDE MCP 桥接路径 |

适配器验收分两步：先让 server 记录该连接取回的新目录版本，再在原生 session 的下一次 prompt 中验证一个只存在于新目录的无副作用工具能被调用。若客户端延迟到准备下一次请求才读取目录，应在该读取时核验版本，避免发送前同步等待造成互等。集成测试还应单独验证整个宿主重启后的恢复；存活连接上的通知不会传给已退出的客户端。

## 持久化、取消和恢复

### 存储接入

`store` 接受文件名或 `SessionStore` 实例。省略时建议在当前工作目录打开 `agent-passage.sqlite`。传入文件名或路径时，SDK 打开或创建对应的 SQLite 数据库，相对路径以初始化时的工作目录为准。传入实例时，所有持久化和调试查询均使用该实例。以下示例是同一应用可选择的两种配置。

```ts
const localSdk = createAgentPassage({ directory: "~/.interviewall", connections, store: "interviews.sqlite" })

const appStore: SessionStore = new ApplicationSessionStore(db)
const appSdk = createAgentPassage({ directory: "~/.interviewall", connections, store: appStore })
```

### SessionStore 契约

```ts
interface SessionStore {
  create(key: SessionKey, initial: SessionState): Promise<StoredSession>
  get(key: SessionKey): Promise<StoredSession | undefined>
  list(projectId: string): AsyncIterable<SessionInfo>
  update(key: SessionKey, expectedRevision: number, changes: SessionChanges): Promise<StoredSession>
  delete(key: SessionKey, expectedRevision: number): Promise<void>
}
```

`SessionKey` 由项目 ID 和本地会话 ID 组成。`get` 取得会话状态及存储修订号，`list` 返回指定项目的会话目录。`create` 只创建新记录，遇到已有键时报告冲突。`update` 把同一次操作涉及的消息、请求状态、工具结果、绑定和压缩记录的增删改作为一批提交，成功后推进存储修订号。该修订号用于并发控制；有效历史版本另行记录。`delete` 删除该会话及其在 Store 中的关联记录。更新和删除都须检查预期修订号；发生冲突或部分写入失败时，该批变更整体不生效。SQLite 可用事务实现这些语义，自定义 Store 可使用其后端等价的原子写入机制。

### 会话数据与恢复

| 持久化对象 | 核心字段和用途 |
| --- | --- |
| 会话与消息 | 项目标识、本地 session ID、原始消息 ID 与顺序、角色、轮次、当前有效历史版本。工作区与授权由宿主提供，调试读取同样受项目边界约束 |
| 请求与工具执行 | 请求 ID、输入标识、连接、状态、可见增量及终态。项目工具保存业务幂等键或结果查询线索。取消、回执丢失和结果未知可以单独识别 |
| 原生绑定与交付记录 | 连接与配置身份、工作区、原生 session ID、同步的历史版本、已发送位置、已确认位置和依据。每个连接至多一个当前绑定 |
| 工具目录与同步记录 | 项目、目录类型、目录内容 ID、公开工具定义；轮次引用实际使用的快照，MCP 绑定按连接实例记录目标、通知、完整列取的版本及依据 |
| 压缩记录 | 压缩 ID、输入及输出版本、起止消息 ID、保留原文 ID、摘要、生成提示词或外部报告来源、前序摘要引用 |

建议同一本地会话的发送、切换所需的绑定更新及压缩串行写入；竞争写入返回可重试的忙状态。SQLite 事务或自定义存储的等价条件更新保护版本。重复的已完成请求返回已保存结果；同 ID 但不同输入报冲突。轮次进行中就记录发送和接收进度。中断后可见的部分输出进入调试记录，结果未知的写操作保留待核实状态。能查证则查证，能复用原幂等键则安全重试，否则交还应用确认。

恢复时先核对连接身份、工作区、权限配置和历史版本。能够确认原生历史是当前有效历史的前缀时，接续并补齐后续消息。交付成功要有可归属的回执或可核对的回放；仅成功启动或恢复进程不能证明某条消息已收到。尾部不确定且无法核实时，新建会话并重放有效历史。若有工具执行结果未决，先处理该状态。对轻微分叉，适配器可提出软 rebase；主动压缩和严格替换始终按新版本重建。预算不足应报告实际可交付范围，显式保留的内容无法放下时返回错误。

## 压缩、绑定切换与调试

`compactContext({ fromMessageId, toMessageId, keepMessages, summaryPrompt })` 使用闭区间。调用方也可用 `summary` 直接提供报告。摘要任务读取选中的输入版本，使用独立调用，不注册业务工具。准备好摘要后，在同一存储事务中登记来源、生成新有效历史并淘汰所有指向旧版本的绑定。失败或版本冲突时不提交压缩。

对于 1～20 条消息，压缩 6～12 并保留第 9 条，下次有效输入是“1～5 → 摘要及第 9 条 → 13～20 → 本轮问题”。切断成对工具调用与结果的范围应返回需要补入的消息 ID。旧原文通过开发者调试查询；再次压缩已有摘要时，保存可追至原消息的来源链。

API 下次按新版本组装历史。Agent 路径新建原生会话，可以将历史材料与当前问题一次交付，避免单独提交历史触发额外回答。同步前失败可安全重试；请求已发出但回执未知时，先进入交付核实流程。旧版本绑定不能再次接收新问题。

调试接口提供本地会话目录、消息、压缩前后对照、仍保留的连接绑定，以及每个原生会话的 SDK 观测记录和 Agent 回放记录。结果标出数据来源、版本和可用能力。原生历史读取应隔离回放事件，避免把调试操作追加为新轮次或重新执行工具。协议日志保留期限和远端历史物理清理沿用原始需求中的待定状态。

### 上层改写与底层自动压缩

**上层 rebase 的建议语义。** 例如已有 Q1/A1、Q2/A2、Q3/A3，上层要改 Q2。建议以 `session.rebase({ afterMessageId: a1, expectedHistoryVersion, operationId })` 保留到 A1（含），提交新的有效历史版本。应用随后用新的请求 ID 发送 Q2′；只想重答时则再次发送原问题。rebase 本身不调用模型。同一本地 session 保留旧尾部供调试，旧问答和依赖旧尾部的摘要不得进入新版请求。如果锚点在已压缩区间内，用可追溯的原文重建保留前缀；原文不足或锚点切开一组工具调用与结果时，返回可用边界，不提交修改。

提交须核对操作 ID、历史版本和会话空闲状态。重复的同一操作返回既有结果；版本过期或仍有活动轮次时拒绝修改，并允许应用先取消和核实结果。各绑定在下一轮前核对新版本。仅确认持有保留前缀的绑定可以继续增量同步；已收到被替换尾部或状态未知的绑定须新建，或使用经适配器验证的精确回滚。上层明确改写历史时，提示词软 rebase 无法保证移除旧尾部。已执行工具的实际效果、幂等键和未决结果继续可查。

**原生 Agent 自行压缩。** 记录能归属到本次原生会话的压缩事件及可见摘要；没有事件支持时显示“不可观测”。原生压缩只更新该绑定的观测记录，不推进 SDK 的有效历史版本或推断已交付位置。Agent 已经自行压缩后，上层仍可单独调用 `compactContext` 或 rebase。严格交接、切换后端及全量重建以 SDK 的有效历史为准。

## 七个主场景的覆盖与验收

此处把“对话压缩”按上层显式选择区间处理，把“上下文压缩”按底层 Agent 自动整理窗口处理。两者可在同一 session 先后发生。

| 场景 | 可以观察的通过条件 |
| --- | --- |
| 1. 正常对话 | 首次发送一条消息，只创建一次原生绑定；同一轮的文本增量、项目工具结果和最终回答归到同一请求。仅返回最终文本的后端也可完成 |
| 2. 接着之前的对话 | 分别覆盖活跃会话续聊、应用重启、原生 ID 失效。第二次只发“把刚才第二题改短”，能引用 SDK 已保存的第二题；调试记录能说明增量接续或重建的依据 |
| 3. 上层区间压缩 | 压缩中段并保留一条原文，检查区间前后内容及新的输入顺序；摘要生成失败仍使用原版本，提交成功后禁止回退旧上下文 |
| 4. 切换底层 Agent | A→B→A 保留本地 ID，A 只补它缺失的历史；再测 Agent→Pi API→Agent，切回时同样核对有效版本、工作区和权限 |
| 5. 工具变化 | 覆盖新增、删除、改 schema、权限撤销、升级及活动轮次。对照 API 快照和 MCP 实际列取，并在下一轮验证新工具真能调用；失去授权的调用执行零次 |
| 6. 底层上下文压缩 | 模拟有事件、无事件两种 Agent；前者显示可见证据，后者标为不可观测。随后切换连接，新后端收到 SDK 有效历史，且本地原文仍可调试 |
| 7. 上层对话 rebase | 修改 Q2 后分别用原连接和另一连接续问。实际交付的上下文不包含旧 A2、Q3/A3 或引用旧尾部的摘要；旧工具执行次数不变，旧版本在调试接口可追溯 |

### 交叉与异常用例

| 触发条件 | 期望结果 |
| --- | --- |
| 同一 session 的两个窗口同时发送；发送中同时请求压缩或 rebase | 一个写入获准，另一方得到可重试的忙状态或版本冲突。用同一请求 ID 重试不会再次调用已完成的业务工具 |
| 等审批时取消；工具执行成功后、结果持久化前断线；旧进程迟到回包 | 结束旧授权并隔离迟到事件。未确认的业务写入先查询或安全去重，无法判定时交还应用。新轮次不能接收旧轮次的回复 |
| 恢复前账号、工作区或文件授权发生变化 | 旧绑定不可直接复用。先让宿主核实目标身份和材料授权，通过后才能交接允许的历史；无法强制执行新权限时，在发送前报能力不匹配 |
| 切到更小窗口或缺少必需输入能力的后端 | 交接前检查必须保留的原文、当前问题和附件。允许裁剪时可从调试记录查到实际范围；必需材料无法送达时返回具体原因，由应用选择压缩或更换连接 |
| 新建绑定或写入最终结果时进程崩溃，重启后收到同一请求 | 区分“确定未发送”与“已发送、结果未知”。前者可重试，后者先核对回执或回放；新原生 ID 尚未登记成功时不得把未知回复标为完成 |
| 摘要覆盖范围与上层改写交叉，或 rebase 时还有未决工具结果 | 失效的摘要可追溯但不参与新输入。未决副作用单独保留，恢复时不能因其所在消息退出有效历史便自动再执行 |

## 验收场景

1. **四种 Agent 分别跑通最小闭环。** 在记录版本和授权方式的真实客户端中完成普通问答、一次 MCP 项目工具调用并续答、流式输出和取消。选用默认模型时记录实际模型；恢复和原生历史查询按声明能力逐项测。每种连接均验证其声明可强制执行的权限边界。未联调或必需能力未通过的连接明确列出缺口。
2. **一个项目工具，两种执行路径。** Pi 原生工具调用和 Agent 的 MCP 调用到达同一个宿主处理函数，各执行一次。包含 `tool_calls` 的普通 JSON 面试报告触发零次工具执行。LearnAll 场景能根据只读资料给出实际行号。
3. **一个业务会话跨 Agent。** A 完成前两轮、B 完成第三轮、第四轮切回 A。验证增量补发；再模拟发送后崩溃与无法回放，验证重建和交付记录。取消恰遇写操作回执丢失时，继续会话不会自动重复写入。
4. **压缩中间区间。** API 和四种 Agent 均使用同一份新有效历史。新会话建立失败时不回退到旧绑定；第二次压缩后能沿摘要链查看首次原文，调试查询不改变后续请求。
5. **外部适配器。** 测试包在业务侧注册一个新 Agent，完成连接、运行、权限回调、取消和释放。对不可用的恢复或原生历史能力返回明确结果。核心包不增加针对测试 Agent 的条件分支。
6. **可替换存储。** 仅传文件名即可创建 SQLite 数据库，重新打开同一文件可读回原会话。对 SQLite 和注入的自定义 Store 运行同一套契约检查，覆盖会话增删改查、项目隔离、压缩来源查询以及并发版本冲突时的整批回滚。

7. **工具列表合并与隔离。** 创建 SDK 时注册基础工具 A、项目工具 B，仅向会话甲追加基础工具 C 和项目工具 D。权限允许时，甲的 API 可使用 A/B/C/D，甲的 MCP 目录提供 B/D；乙的 API 可使用 A/B，乙的 MCP 目录只提供 B。上述断言只针对这四个注册工具。再验证同名注册整批失败和运行中新增工具下一轮才可见。

8. **旧会话继承新工具。** 在 v1 创建甲、乙两个会话，仅甲追加专属工具。v2 新增一个项目工具和一个 API 基础工具。沿用同一 Store 打开两个原 session ID；分别检查 API 和 MCP 端可见性、甲的专属工具隔离、原文与摘要可查，以及只增加 API 工具时原生 Agent 绑定可复用。对仅在建会话时发现工具的后端，验证刷新失败或重建失败不会让业务请求带着过期目录执行。

9. **目录变化检测。** 对已保存的 v1 快照重启宿主。调换注册顺序或仅更换处理函数，目录 ID 应相同；增删工具、改同名工具的参数 schema，应能列出准确差异。通知 v2 后模拟未重列、分页中断、v3 已列取后 v2 响应迟到及连接重建，分别验证调试状态和本轮选用的目录。

这一版设计用于确定 SDK 的公共边界。两个业务项目接入时各自决定 session 粒度；实现计划以设计审阅结果为依据。
