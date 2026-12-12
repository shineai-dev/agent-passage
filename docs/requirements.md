# AgentPassage 原始需求

2026-12-03 · 待项目发起人审阅

AgentPassage（仓库名 `agent-passage`）是供其他服务嵌入使用的 Agent 会话 SDK。LearnAll 和 InterviewAll 是最初的两个使用方。一个小应用应当能够打开会话、发送普通消息、让 Agent 使用工具完成任务，并在应用重启或切换 Agent 后继续对话。接入使用调用方有权使用的自定义模型 API 或 Agent 接口，遵循相应服务允许的使用方式和授权范围。

## 1. 从应用开发者的角度使用

应用配置连接、工作目录和可授予的权限，以稳定的本地 `sessionId` 打开或恢复会话。每次调用只提交本轮消息。SDK 从自己的会话存储取历史，负责与底层连接交互、流式返回结果和处理工具调用。应用可以订阅进度、停止当前调用，也可以注册自己才懂的业务工具。

例如，InterviewAll 指定简历目录后，就能让 Agent 阅读简历、围绕候选人的经历出题。只有“按面试 ID 查询评分”这类工具需要 InterviewAll 提供。面试报告由应用决定何时正式保存。以下方法名用于说明调用方式。

```ts
const session = await sdk.openSession({
  id: interviewId,
  connection: "deepseek-agent",
  workspace: resumeDirectory,
})

const answer = await session.send("阅读简历，针对项目经历提出三道追问。", { signal })
```

## 2. 工具调用走协议，正文保留业务含义

**直连模型 API 的技术选型（已确认）。** AgentPassage 直接使用 Pi 的模型 SDK `@earendil-works/pi-ai` 对接供应商 API，包括按受支持协议配置的自定义端点。由 Pi 处理供应商请求格式、流式响应和原生工具调用事件。AgentPassage 负责选取本轮有效上下文，校验并执行已授权的内置工具或项目工具，再通过 Pi 把结果返回模型，继续当前轮次。应用仍然只需向 AgentPassage 提交本轮消息。DeepSeek Harness 的多供应商适配器 `@deepseek-ai/dsh-llm-pi-ai` 也直接依赖这个包，可参考其自定义端点配置。[Pi AI SDK](https://github.com/earendil-works/pi/tree/main/packages/ai) · [DeepSeek Harness 适配器](https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/llm/llm-pi-ai)

这是从现有模块拆出来时最主要的改造。LearnAll 的本地 Agent 工具路径把工具定义写入提示词，要求 Agent 在正文中返回包含 `tool_calls` 的 JSON，再由调用方解析执行。新 SDK 应让工具调用通过正式的工具接口传递。业务仍可要求模型返回 JSON 报告；报告中即使出现 `tool_calls` 字段，也只按业务数据处理。[现有本地 Agent 工具路径](../../learnall/packages/ai/src/agent-tools.ts)

| 能力 | ACP Agent | 自定义模型 API |
| --- | --- | --- |
| 基础工具，如读文件、搜索和写文件 | 优先复用 Agent 已有且获准使用的工具 | SDK 提供可扩展的内置工具，通过模型 API 的原生工具调用执行 |
| 项目级工具，如查询某一轮面试的评分 | SDK 通过 MCP server 向 Agent 暴露工具，结果回到发起调用的同一轮 | SDK 将同一份工具定义转成 API 工具描述，执行同一个业务实现，按调用 ID 返回结果 |
| 模型的最终回答 | 消费 Agent 的输出和事件 | 消费模型的输出和事件 |

两类工具均支持 SDK 初始化和 session 追加。内置工具列表允许应用扩展，供直连 API 使用；项目工具同时供 API 和 Agent 使用。SDK 配置的工具可由所属项目的会话复用，session 追加的工具仅对该本地会话生效。每轮分别合并同一类别下的两层注册，再按后端和授权范围提供工具。例如，为面试 A 追加“查询本轮评分”，面试 B 的 API 请求与 MCP 工具目录都不应出现它。

应用可以把处理函数留在自己的进程中，以便使用现有数据库连接和身份上下文。通用 ACP 适配器优先使用会话的 `mcpServers`。Magpie 的 `agy-cli` 值得参考的是 MCP 调用如何返回当前 Agent 轮次；它为 agy 采用的 `--ide-mcp-port` 接法属于该适配器的特殊处理。[ACP 会话与 MCP](https://agentclientprotocol.com/protocol/v1/session-setup#mcp-servers) · [K8 工具桥接分析](../../../learning/magpie/K8-agy-cli运行时.md)

**已有会话遇到系统升级。** SDK 或项目升级并注册新工具后，已有会话在新版运行时的下一轮自动按所属项目、后端和原授权范围取得适用的工具，沿用原本地 session ID 和对话。已开始的轮次使用启动时的工具列表。会话专属工具继续限定在该会话。

**工具列表变化可追溯。** SDK 保存每轮实际提供的工具定义快照。即使应用重启，也能从旧会话查出某个工具何时新增、移除或修改了公开定义。对 SDK 提供的 MCP 项目工具，还应能区分“新目录已准备”“已通知该连接”和“该连接已列取新目录”。变更只影响实际可见目录发生变化的后端和会话。

## 3. 本地会话、原生会话与持久化

本地 `sessionId` 由应用使用，跨模型、跨连接、跨进程重启保持稳定。SDK 通过统一的 `SessionStore` 接口保存业务侧完整可见的消息、稳定的消息 ID 和顺序、工具调用及结果、轮次状态，以及上下文压缩记录。默认实现为 SQLite，应用只传数据库文件名即可使用。应用也可注入自己的存储实例，只要实现 SDK 所需的新增、读取、更新、删除和列表查询，并能一致地提交同一次会话变更。临时内存存储也走同一接口。[已有会话存储接口](../../learnall/packages/ai/src/conversation.ts) · [LearnAll 的 SQLite 实现](../../learnall/apps/service/src/conversation-state-store.ts)

一个本地会话可绑定多个 ACP 连接。对同一连接，同时只有一个当前使用的原生 session ID。绑定记录包括工作区、历史版本、已发送位置和有依据可确认的交付位置。普通切换可恢复原绑定；压缩成功的处理规则见第 5 节。

例如，同一个 `interview-42` 可以先在 DeepSeek 的 `ds-101` 完成前两轮，第三轮切到 CodeBuddy 的 `cb-78`。首次切换时，SDK 从数据库构造当前有效历史。第四轮切回 DeepSeek 时，若其历史仍匹配，就接续 `ds-101`，只补上第三轮，再发送第四轮问题。补发的历史工具结果只作为记录，已执行的写文件或保存报告操作不能因为切换而重复执行。

## 4. 接续、分叉与全量重传

参考 K8 的三条路径。SDK 已有明确的本地会话 ID 和数据库历史，使用方无需像 Magpie 的 HTTP 客户端一样每轮上传全量对话。[K8 会话恢复与分叉案例](../../../learning/magpie/K8-agy-cli运行时.md)

| 条件 | 期望行为 |
| --- | --- |
| 有依据确认的历史与当前有效历史一致 | 活跃会话直接续用。重启后按后端能力 resume/load，只补缺少的部分。SDK 在轮次进行中记录发送和接收进展，按回执或可核对的回放更新确认位置。崩溃后若存在已发送但无法核实的尾部，从本地有效历史重建。resume 成功只表明已接续会话 |
| 历史有共同前缀，尾部发生分叉 | 找到一致位置，交给适配器判断能否 rebase。agy 的软 rebase 通过提示词要求忽略旧尾部，模型仍可能引用旧内容。需要严格替换上下文时应重建 |
| 没有可用绑定、原生会话丢失，或分叉无法可靠修复 | 新建原生会话，从数据库重传当前有效历史。已应用的摘要和保留原文一并生效。超出后端预算时应让开发者能查到实际送达范围 |

取消作用于当前调用。ACP 连接转发取消请求，API 连接中止请求或响应流。跨轮次和重启保留部分输出、已完成的工具结果，以及执行结果未知的业务操作。继续时，项目工具可查询原操作结果，或用同一业务幂等键安全重试。两者都不可用时，SDK 向应用返回待确认状态，调试接口可追踪后续处理。对于只能观察的 Agent 原生工具，记录实际可确认的结果。[ACP 轮次生命周期](https://agentclientprotocol.com/protocol/v1/prompt-turn)

**上层对话 rebase（接口语义草案）。** 例如修改已获回答的第二题，应用应能在同一本地 session 里指定保留到哪里，从该处重新继续。SDK 保存旧版本供调试，更新当前有效历史，并使各连接在下次发送前完成同步。已经执行的业务工具可能改变外部状态，重写历史不撤销这些操作，也不能重放它们。SDK 主动改写业务历史与适配器为恢复原生会话所作的软 rebase 分别记录。[首版技术设计](technical-design.md#上层改写与底层自动压缩)

## 5. 使用方主动压缩指定范围的上下文

SDK 提供 `compactContext()`。应用决定何时压缩、选哪段、保留什么，无须向 SDK 引入“面试轮次”等业务概念。范围使用本地消息 ID，起点和终点均包含在内。应用可以传入自己的摘要提示词，也可以直接提供已有报告作为摘要。

```ts
await session.compactContext({
  fromMessageId: round.firstMessageId,
  toMessageId: round.lastMessageId,
  summaryPrompt: "保留候选人的关键主张、原话证据、数字和待追问项。",
  keepMessages: [keyAnswerId],
})
```

- **自定义摘要。** 可用 `summary: roundReport` 直接提供结果。使用 `summaryPrompt` 时，它只指导此次摘要生成，SDK 记录提示词、来源范围、保留的消息 ID 和最终摘要。
- **替换中间区间。** 原有消息 1～20，只压缩 6～12，并保留第 9 条原文。后续上下文按“1～5 → 摘要及第 9 条原文 → 13～20 → 新问题”排列。建议遇到范围切断工具调用与结果时明确报错，指出应纳入的消息。
- **API 后端。** 后续请求直接使用重新组装的历史。这样只需指定范围和摘要要求，上层无需编写裁剪算法、工具循环或历史恢复逻辑。
- **ACP 后端。** 压缩成功即提交新的有效历史版本，并淘汰指向旧版本的 ACP 绑定。SDK 不再保留这些绑定供恢复或调试。每个连接再次使用时须先同步新版本，可新建原生会话并交付有效历史。同步失败时返回可重试错误，当前问题不得发往旧绑定。摘要生成失败则本次压缩未提交，原有效版本继续可用。
- **原文可追溯。** SDK 在本地保存被摘要覆盖的业务消息，首版仅通过开发者调试接口查看这些原文。正常发送、恢复和跨连接重建均使用当前有效历史，只有 `keepMessages` 选中的区间内原文继续进入模型上下文。查看原文不改变当前上下文。
- **压缩前后关联（已确认）。** 每次成功压缩都有稳定的压缩记录 ID，关联本地 session、压缩前后历史版本、输入区间、被保留的消息 ID 和输出摘要。开发者可以从摘要找到原文，也可以从原消息查到涉及它的压缩记录。再次压缩若覆盖已有摘要，保留对来源压缩记录的引用。关联以本地消息和摘要为依据，旧 ACP 绑定淘汰后仍可查询。
- **调试验收。** 第一次压缩第 6～12 条并保留第 9 条原话，第二次压缩的输入包含第一次的摘要。在调试接口打开第二次摘要，应能沿第一次压缩记录查回第 6～12 条原文，并看到第 9 条曾被显式保留。从第 9 条也能反查第一次压缩。关闭调试查询后继续发送消息，组装请求时仍采用第二次压缩后的有效历史。
- **待定项。** ACP 端旧会话的物理清理和 SDK 协议日志的保留期限另行确定。本地调试所需的业务消息由 SDK 存储提供。

**底层 Agent 自行压缩。** Agent 为控制自身上下文窗口而生成的摘要归属于该原生会话。SDK 按适配器实际可观测的情况记录事件及来源，保留本地有效业务历史。以后切换 Agent 或重建时仍采用 SDK 已提交的历史版本。

## 6. 开发者调试接口

开发者应能列出自己的本地会话，打开消息列表，沿着仍保留的绑定逐个查看 ACP 原生会话。压缩后可核对摘要、当前有效版本、各连接实际同步到的版本以及恢复或重建的原因。

| 查询对象 | 需要返回的内容 |
| --- | --- |
| 本地业务会话 | 本地消息、工具结果、取消或中断状态、摘要及来源消息 |
| 一次压缩的前后对照 | 按压缩记录查询输入版本中的消息、输出版本中的摘要及保留原文；多次压缩后仍可沿来源追到最初的业务消息 |
| 该本地会话的 ACP 绑定 | 连接标识、仍保留的原生 session ID、创建或替换原因、已发送范围、已确认范围及其依据 |
| 某个原生 session 的 SDK 观测记录 | SDK 实际发送和收到的消息与事件，包括初次交接、增量补发、摘要和恢复路径 |
| ACP 端会话目录和某个原生 session 自己保存的对话 | 按适配器能力列出会话，通过 Agent 回放或其可读存储取得记录，并标明来源。原生历史不可读取时，返回能力状态；可另行查看 SDK 观测记录 |

ACP 的 `session/list` 提供目录，支持 `loadSession` 的 Agent 可通过 `session/load` 回放历史，`session/resume` 只负责接续。原生可回放历史、SDK 实际观测记录和模型某次推理的上下文有各自的可见范围。[ACP 会话目录](https://agentclientprotocol.com/protocol/v1/session-list) · [ACP 加载与恢复](https://agentclientprotocol.com/protocol/v1/session-setup#loading-sessions)

## 7. 权限与扩展

应用声明允许的工作区和操作范围。SDK 对自己执行的工具负责校验。ACP Agent 发出 `session/request_permission` 时，SDK 可以按用户设置处理，或交给上层回调；当前轮次取消时，待处理审批也应结束。Agent 自带的工具可能直接访问本机，严格只读等承诺需要 Agent 或运行环境能够落实。适配器应报告它能提供的保证，供上层选择连接。[ACP 权限请求](https://agentclientprotocol.com/protocol/v1/tool-calls#requesting-permission)

首版内置 **CodeBuddy、DeepSeek Harness、Codex、agy CLI** 四种底层 Agent，四者与使用方新增的 Agent 均实现同一套适配器契约。契约覆盖启动、能力发现、会话、取消、权限、MCP 工具接入及可选的原生历史读取。标准 ACP 可复用通用实现，Codex 通过 app-server 实现同一契约。内置工具扩展和项目工具列表通过注册接口提供，分别服务直连 API 和两类后端共用的业务工具。[首版技术设计](technical-design.md)

## 8. 参考基线与审阅后待定项

- **功能覆盖。** 以 LearnAll 的仓库研读和只读引文、InterviewAll 的连续面试和结构化报告作为 SDK 能力验收场景。本轮聚焦 SDK 能力，两个应用后续各自改造接入。发起人倾向于一场面试使用一个 SDK session，必要时压缩，具体映射留到 InterviewAll 改造时决定。
- **现有实现。** LearnAll 的私有 Node.js 包 `@learnall/ai` 是拆分起点，覆盖自定义 OpenAI 兼容 API、DeepSeek Harness ACP、CodeBuddy ACP 和 Codex app-server。InterviewAll 使用带项目补丁的 `0.1.1-interviewall.2`。Codex app-server 单独按其协议评估。[模型包说明](../../learnall/packages/ai/README.md) · [InterviewAll 初始接入决策](../../interviewall/docs/superpowers/specs/2026-11-23-interviewall-design.md)
- **参考项目。** Agent Shuttle 用于参考多种 Agent 的统一调用、会话和能力声明。Magpie 社区的 agy-cli 重点参考 MCP 工具往返、resume、rebase、全量重传及不可观测的边界。[Agent Shuttle](https://github.com/Plartex/agent-shuttle) · [agy-cli 本地说明](../../magpie-plugins/packages/agy-cli/README.md) · [K8 运行时笔记](../../../learning/magpie/K8-agy-cli运行时.md)
- **留待设计及验证。** 四种连接在目标客户端版本上的能力矩阵、存储格式和迁移方式、各后端历史预算、摘要默认策略，以及是否需要独立 HTTP 兼容入口。上层改写旧轮次的行为已有草案，具体接口签名待审阅。
