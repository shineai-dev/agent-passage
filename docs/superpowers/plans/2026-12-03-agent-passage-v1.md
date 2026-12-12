# AgentPassage 首版实施计划

2026-12-03 定稿 · 2026-12-12 已完成 12 项实现及独立安装验收。DeepSeek Harness 真实模型轮次仍缺少凭据，具体结果见[验证记录](../../verification.md)。

> 实施采用 Superpowers 的 subagent-driven-development。每项任务通过需求核对与代码审查后，再勾选对应步骤。

**目标**　交付可从独立 Node.js 项目使用的 Agent 会话 SDK，让同一业务会话通过 Pi 直连 API 或四种本地 Agent 继续工作，并可解释工具、历史与权限的实际交付情况。

**架构**　统一会话运行时持有业务历史、请求状态和目录快照。SessionStore、AgentAdapter 和宿主工具执行入口分别承担持久化、原生协议与业务副作用。上层 API 使用同一 session ID，底层差异集中在适配器。

**技术栈**　TypeScript、Node.js、npm、SQLite、Pi AI SDK 与 MCP。计划采用 Vitest 做确定性协议测试；开发机当前 Node.js 为 26.13.0，最低支持版本以依赖要求和实际安装测试确定。

**设计依据**　[首版技术设计](../../technical-design.md) · [原始需求](../../requirements.md)

## 分工与公共约束

- 中级编码任务使用 **DeepSeek V4.1**，高级编码任务使用 **GPT‑6.2 Astra**。每项任务下方给出建议分配。开始派工时核对工具实际可选的模型标识；高风险接口和最终集成由高级模型复核。
- 首版内置 CodeBuddy、DeepSeek Harness、Codex、agy CLI。真实服务凭据由宿主提供，只用供应商允许的接口。协议替身在临时目录中运行，常规测试不依赖账号。
- 修改范围是 AgentPassage。LearnAll、InterviewAll、Magpie 本地源码作为行为参考；业务应用迁移另行安排。对照 LearnAll 的 `packages/ai/src/{conversation,agent-process,agent-command,acp,codex}.ts` 和 InterviewAll 的 `vendor/README.md`。工具调用统一走协议。
- 目录按各任务的文件清单创建。相互独立的适配器各自负责协议映射，集成任务统一完成默认注册。共享契约改动先落地再并行，以免多方同时改公开入口。
- 每个任务完成一次红灯、实现、绿灯和限定文件提交。表中依赖表示可开始的最早时机；任务 8、9 可并行，任务 11 在任务 6 后可用协议替身推进。

## 审阅重点

| 特殊情况 | 必须看到的结果 | 覆盖任务 |
| --- | --- | --- |
| 同一文件内不同项目使用同名会话，两个写者竞争 | 项目隔离，失败的一批没有半成品 | 2 |
| 业务写入已成功，用户随后取消且回执丢失 | 结果可核实或标记未决，不能再次盲写 | 3、7 |
| 原生恢复成功却无法确认最后一段历史 | 从当前有效版本重建；已发和已确认可分别查询 | 6 |
| MCP 服务迟到的旧调用或旧目录通知跨轮到达 | 旧调用不执行，旧版本不覆盖新版本 | 7、10 |
| 上层改写恰好覆盖摘要或历史工具副作用 | 旧摘要退出有效输入，原文和副作用的记录仍可查 | 11 |

## 任务清单

### 1. 公开入口与第一轮对话

**负责模型**　DeepSeek V4.1。**依赖**　起点。
**文件**　`package.json`、`package-lock.json`、`tsconfig.json`、`src/index.ts`、`src/sdk.ts`、`src/adapters/types.ts`、`tests/fixtures/echo-agent.ts`、`tests/sdk.test.ts`。
**接口**　createAgentPassage(options)、registerAgent(adapter)、registerConnection(config)、openSession(options)、send(text, options)。导出设计中的 AgentAdapter、AgentConnection、NativeSession 和事件类型。

- [x] 写用例 `echoOnce`。注册测试 Agent，连续发两条消息，仅创建一个原生会话。文本增量拼出最终回答，返回正文中的工具 JSON 触发零次执行；同 kind 重复注册失败。
- [x] 运行 `npx vitest run tests/sdk.test.ts`，确认失败来自待实现的行为；先建立安装测试框架所需的最小 package.json。
- [x] 搭起 TypeScript ESM 包和 npm test/typecheck/build 脚本，以内存实现完成公开路径。明确定义 connect/open/run/close 的所有者及终态，退出时只释放此实例持有的资源。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 2. 存储契约与 SQLite

**负责模型**　DeepSeek V4.1。**依赖**　1。
**文件**　`src/store/types.ts`、`src/store/memory.ts`、`src/store/sqlite.ts`、`src/sdk.ts`、`tests/store.test.ts`。
**接口**　实现 SessionStore 的 create/get/list/update/delete，与设计签名一致。createAgentPassage 的 store 接受文件名、SessionStore 实例或缺省。

- [x] 写用例 `storeContract`。复用同一套断言验 SQLite 和注入的内存 Store。相同 session ID 跨项目隔离；两个写者持同一修订号只成功一次；压缩记录写入失败整批回滚；关闭后以相同文件名重开能读回消息。
- [x] 运行 `npx vitest run tests/store.test.ts`，确认失败来自待实现的行为。
- [x] 用 node:sqlite 实现按项目和会话查询、修订号条件更新和原子提交。区分存储修订号与业务历史版本；由调用方注入的共享数据库按所有权释放。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 3. 请求、取消与未决副作用

**负责模型**　GPT‑6.2 Astra。**依赖**　1、2。
**文件**　`src/session/turn.ts`、`src/session/operations.ts`、`src/sdk.ts`、`tests/turn.test.ts`。
**接口**　send(text, { requestId, signal, onEvent }) 持久化已发送、已确认及终态；项目工具可关联业务幂等键和结果查询。

- [x] 写用例 `cancelAfterEffect`。注入向临时文件追加记录的测试工具，在写入成功、回执尚未持久化时中断。重启后以同一请求 ID 重试，分别模拟宿主能查回与无法查回原结果。两种情况下文件都只有一条记录，后者返回待确认。同 ID 换输入报冲突，并发请求和迟到输出不会产生第二轮回答。
- [x] 运行 `npx vitest run tests/turn.test.ts`，确认失败来自待实现的行为。
- [x] 将每个可观察进展写入 Store。同一会话写入串行并校验修订号；区分未发送可重试、已发送待核实和已完成可重放。结束时关闭该轮许可，丢弃过期事件。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 4. 两类工具与目录快照

**负责模型**　DeepSeek V4.1。**依赖**　1、2。
**文件**　`src/tools/registry.ts`、`src/tools/catalog.ts`、`src/tools/executor.ts`、`src/tools/filesystem.ts`、`src/sdk.ts`、`tests/catalog.test.ts`。
**接口**　tools: { builtin?, project? } 可在 SDK/openSession 注入；session.addTools(tools) 从下一轮生效。公开目录生成 catalogId。

- [x] 写用例 `diffAfterUpgrade`。SDK 注册基础 A、项目 B，仅甲追加基础 C、项目 D。甲的 API 得 ABCD，MCP 得 BD，乙各得 AB、B。重开 Store 加工具可见差异；只改注册顺序或处理函数，目录 ID 相同。
- [x] 运行 `npx vitest run tests/catalog.test.ts`，确认失败来自待实现的行为。
- [x] 按设计规范化公开定义、哈希并持久化快照；同名冲突整批拒绝。提供读、搜、写基础工具，按解析后的路径在实际执行时验证当前授权，包括目录链接、越界访问和权限撤销。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 5. Pi 直连 API

**负责模型**　DeepSeek V4.1。**依赖**　2–4。
**文件**　`src/api/pi.ts`、`src/sdk.ts`、`tests/fixtures/model-server.ts`、`tests/pi.test.ts`。
**接口**　API 连接按配置选取模型、协议和自定义端点，用 Pi 原生流和调用 ID 驱动项目与基础工具。

- [x] 写用例 `nativeToolRoundTrip`。一个本地模拟端点先返回工具事件，再校验工具结果的 ID 并生成 JSON 报告。断言工具执行一次、纯 JSON 正文执行零次、signal 中止后不再启动新一步。
- [x] 运行 `npx vitest run tests/pi.test.ts`，确认失败来自待实现的行为。
- [x] 锁定实际采用的 @earendil-works/pi-ai 版本，依据该版本的类型与官方示例实现；对工具参数验证、错误结果和取消走公共执行入口。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 6. 原生会话、后端切换与恢复

**负责模型**　GPT‑6.2 Astra。**依赖**　1–3、5。
**文件**　`src/session/bindings.ts`、`src/session/history.ts`、`src/session/turn.ts`、`tests/recovery.test.ts`。
**接口**　绑定键包含项目、session、连接和配置身份；适配器提供 inspect/open/restore 和本次 effective，运行时决定增量补交或重建。

- [x] 写用例 `switchAndRecover`。测试 Agent A 两轮→B 一轮→A、A→Pi→A；断言 A 仅收到缺失历史。注入进程崩溃、外部更改、ID 失效、resume 成功却无法核实尾部，验证从当前历史重建与写工具不重复。
- [x] 运行 `npx vitest run tests/recovery.test.ts`，确认失败来自待实现的行为。
- [x] 以连续可核实前缀决定恢复，记录决策依据。支持预算检查、切换模型和不可用模型的错误；身份、授权、工作区变化时重新校验。适配器仅对能证明安全的非严格分叉使用已有补偿能力。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 7. MCP 工具桥接、授权与刷新

**负责模型**　GPT‑6.2 Astra。**依赖**　3、4、6。
**文件**　`src/mcp/server.ts`、`src/mcp/stdio.ts`、`src/mcp/host.ts`、`src/mcp/sync.ts`、`src/session/permissions.ts`、`tests/mcp.test.ts`。
**接口**　宿主持有工具函数，独立 stdio 入口供 Agent 启动；tools/list、tools/call、目录变更通知和 TurnHost 授权使用相同会话及轮次身份。

- [x] 写用例 `lateCallAndRelist`。用独立进程调用 MCP 工具并取回真实结果。A 轮取消后迟到的写调用在 B 轮执行零次；新目录通知后未重列、分页中断、旧响应迟到均不能标为最新已列取。
- [x] 通过 MCP 的 `tools/call` 执行任务 3 的追加操作，在宿主成功写入后切断响应通道。重连并重试同一业务操作，断言文件仍只有一条记录，调试接口能查到已核实或待确认的状态。
- [x] 运行 `npx vitest run tests/mcp.test.ts`，确认失败来自待实现的行为。
- [x] 经受限本地通道把调用交给宿主；握手与每次调用校验身份、输入和权限。记录目录目标、通知和完整列取证据，支持延迟发现的有界同步或重建。无权限处理器时明确拒绝未授权操作。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 8. 通用 ACP、CodeBuddy 与 DeepSeek Harness

**负责模型**　DeepSeek V4.1。**依赖**　6、7。
**文件**　`src/adapters/acp.ts`、`src/adapters/process.ts`、`src/adapters/codebuddy.ts`、`src/adapters/deepseek-harness.ts`、`tests/fixtures/acp-agent.ts`、`tests/acp.test.ts`。
**接口**　导出 createAcpAdapter(config)，两个内置适配器使用同一工厂；通过新建或恢复会话注入 MCP，按握手能力映射模型、事件、权限、取消和读取。

- [x] 写用例 `acpContract`。测试普通问答、恢复、拒绝、取消、同一会话工具更新、动态模型选项 ID 和原生默认模型。以 SDK 使用方身份注册第五种标准 ACP Agent，核心分派无须修改。
- [x] 运行 `npx vitest run tests/acp.test.ts`，确认失败来自待实现的行为。
- [x] 参考 LearnAll 的命令解析、JSON-RPC 与 InterviewAll 的模型选择补丁；对接目标版本实际暴露的模型和能力。Windows 程序、路径含空格、CLI 子进程关闭均走真实管道测试。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 9. Codex app-server

**负责模型**　DeepSeek V4.1。**依赖**　6、7。
**文件**　`src/adapters/codex.ts`、`tests/fixtures/codex-app-server.ts`、`tests/codex.test.ts`。
**接口**　Codex 原生 thread/turn 映射到 AgentAdapter，MCP 配置隔离在 SDK 管理的连接范围。

- [x] 写用例 `codexThreadContract`。覆盖 thread/start、thread/resume、turn/start、turn/interrupt、回复前先到的通知、MCP 列表更新开关关闭时的刷新或重建，以及不能落实只读时的错误。
- [x] 运行 `npx vitest run tests/codex.test.ts`，确认失败来自待实现的行为。
- [x] 复用验证过的协议解析思路，检查每次协商的模型、沙箱和 MCP 可用性；目标版本的有效范围及刷新结果纳入适配器能力与诊断。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 10. agy CLI

**负责模型**　GPT‑6.2 Astra。**依赖**　6–8。
**文件**　`src/adapters/agy.ts`、`tests/fixtures/agy-agent.ts`、`tests/agy.test.ts`。
**接口**　实现同一 AgentAdapter；普通 ACP 连接能力与 agy 特有的 MCP 工具发现行为集中在此适配器。

- [x] 写用例 `agyPromptCatalog`。旧 prompt 使用旧目录；通知后端重新列取，新的无副作用工具在下一次 prompt 可用。验证目录获取失败、恢复失败与全量重建，无工具发生二次执行。
- [x] 运行 `npx vitest run tests/agy.test.ts`，确认失败来自待实现的行为。
- [x] 先用目标版本核实官方可用的接入口。需要 IDE MCP 通道时按实际版本映射到公共 MCP host；沿用用户已有授权和客户端明确开放的能力。用 K8 对照差异，记录协议与版本证据。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 11. 区间压缩、上层 rebase 和调试

**负责模型**　GPT‑6.2 Astra。**依赖**　2、3、6。
**文件**　`src/session/compaction.ts`、`src/session/rebase.ts`、`src/session/history.ts`、`src/debug.ts`、`src/sdk.ts`、`tests/history.test.ts`。
**接口**　compactContext({ fromMessageId, toMessageId, keepMessages, summaryPrompt | summary })；rebase({ afterMessageId, expectedHistoryVersion, operationId })；调试接口列本地会话、绑定、观测事件、原生回放、压缩来源与目录。

- [x] 写用例 `compactThenRebase`。对 1–20 压缩 6–12 保留 9，再压缩一次。反查两层来源，校验 13–20 仍交付。切开工具对报错。改 Q2 后不得带入旧 A2 和引用它的摘要；执行过的写操作次数不变。
- [x] 运行 `npx vitest run tests/history.test.ts`，确认失败来自待实现的行为。
- [x] 在事务中提交历史版本和旧绑定淘汰。摘要调用禁用业务工具。版本不匹配或摘要失败保持原状态；严格替换采用重建或精确回滚。对原生压缩记录可观测范围；调试读取隔离回放，保持请求数和工具调用数不变。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

### 12. 交付验收与独立安装

**负责模型**　GPT‑6.2 Astra。**依赖**　1–11。
**文件**　`src/index.ts`、`package.json`、`README.md`、`tests/acceptance.test.ts`、`tests/live-agents.test.ts`、`docs/verification.md`。
**接口**　按实际异步 Node.js 应用从打包后的 SDK 导入，验证四个 Agent 的能力矩阵及外部适配器契约。

- [x] 写用例 `installedConsumer`。从临时项目安装本地 npm pack 产物，验证导出、SQLite 重开、子进程可定位 MCP stdio 入口。LearnAll 只读引文、InterviewAll JSON 报告、A→B→A 和五种连接上的压缩都按有效输入及工具次数断言。
- [x] 运行 `npx vitest run tests/acceptance.test.ts`，确认失败来自待实现的行为。
- [ ] 补齐真实客户端证据（尚缺 DSH 模型轮次及客户端自动选择的具体模型 ID）。每个内置 Agent 都记录版本、模型、问答、工具回传并续答、取消、目录刷新、恢复和能兑现的权限。未取得真实结果的格子写明原因；不得用替身通过代替真实支持结论。
- [x] 重跑上述用例及 `npm run typecheck`，检查通过后提交本任务涉及的文件。

## 完成判据

- [x] 从干净检出运行 `npm ci`、`npm run typecheck`、`npm test`、`npm run build`、`npm pack`；核实产物可被临时项目安装并通过公开入口使用。
- [x] 按设计“七个主场景”逐项核对：正常对话（1、12）、接续（6）、上层区间压缩（11）、切换底层（6、12）、工具变化（4、7、10）、原生压缩（11）、上层 rebase（11）。并发、取消、权限变化、窗口不足、进程崩溃及未决工具分别由任务 2、3、4、6、7、11 验证。
- [x] 四客户端联合验收只在 `AGENT_PASSAGE_LIVE=1` 时启动客户端。默认运行 `npm test` 时验证常规套件可离线通过。需要联调时在新的 PowerShell 窗口执行以下两行，将四个客户端的版本、逐项结果及受阻原因写入验证记录。

  ```powershell
  $env:AGENT_PASSAGE_LIVE = '1'
  npx vitest run tests/live-agents.test.ts
  ```
