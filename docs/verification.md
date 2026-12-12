# AgentPassage 验证记录

## 本机协议预检

2026-12-03 在 Windows 上使用独立子进程完成以下检查。四个进程都收到了初始化请求并返回响应。本次预检没有发送模型提示词。

| 客户端 | 本机入口与版本 | 已观察到的响应 |
| --- | --- | --- |
| CodeBuddy Code | `codebuddy --acp`，2.188.1 | ACP v1，声明支持加载会话及 HTTP、SSE MCP |
| DeepSeek Harness | Windows 桌面宿主的 ACP 入口，`dsh --version` 为 0.2.2-rc.5 | ACP v1，声明支持 resume、list、close 及 HTTP MCP。宿主握手报告的适配器版本为 0.0.1 |
| Codex CLI | `codex app-server --stdio`，0.173.0-alpha.4.1 | 通过标准输入输出收到 app-server 的 initialize 响应 |
| agy CLI | `%LOCALAPPDATA%/agy/bin/agy.exe acp`，1.5.22 | ACP v1，声明支持 load、resume、list、close |

另在临时工作区对 agy 发出 `session/new`，通过标准 `mcpServers` 字段传入一个 stdio MCP 服务。该服务实际收到了 `server/discover`、`initialize`、`notifications/initialized` 和 `tools/list`。在这个版本上，建会话时发现工具可直接走 ACP 的标准入口。

真实模型轮次与 SDK 验收结果见下文。
## 公开 SDK 验收方法

独立消费测试在系统临时目录新建 ESM 项目，安装本次构建的 tarball，运行 `from "agent-passage"` 的脚本。该脚本从外部适配器收到的默认参数启动 stdio 子进程，完成 MCP 初始化、列取和调用，将宿主生成的随机回执送入回答，关闭 SDK 后重开 SQLite 读取保存的消息。

本地协议测试向 Pi 发送结构化工具调用，检查下一次模型请求里的工具结果是否包含临时资料的真实行号及随机原文。随后验证带 `tool_calls` 的普通面试报告原样返回，累计执行恰好一次。切换和压缩测试从 ACP 请求日志、Codex fixture 的 turn 输入及 Pi HTTP 请求体读取交付文本，检查被替换的秘密已移除、摘要和前后文仍在；这部分使用协议替身。

真实探测使用已构建的包、当前客户端授权和独立临时工作区。宿主在工具调用时生成随机 UUID，要求执行一次且回答包含该值。刷新后用第二个工具重复检查。业务恢复要求关闭 SDK、重开 SQLite 并回答首轮随机标记。取消要求先观察到文本，权限检查只写临时工作区中的指定文件。到时或断言失败均使 Vitest 返回非零。默认跳过真实探测，单客户端命令见 README。
## 真实 SDK 结果（12 月 4 日首测，12 月 12 日复核）

Windows 上先运行 `npm run build`，再用四个 Vitest 进程分别选择客户端。每次使用新工作区和 SQLite 文件，沿用本机登录及默认模型。第一次每轮限时 35 秒，复测放宽至 75 秒。表中版本取自首次预检。12 月 12 日复测了 CodeBuddy、Codex 和 DeepSeek Harness，agy 沿用 12 月 4 日的结果。客户端自行选择默认模型，未记录具体模型 ID。

| 客户端 | 问答 | 初始工具 / 新增工具 | SQLite 重开 / 原生回放 | 收到文本后取消 | 显式原生只读 |
| --- | --- | --- | --- | --- | --- |
| CodeBuddy 2.188.1 | 返回 5 | 两个工具各执行一次，回答均含对应 UUID | 同一原生 ID 答出 UUID，回放含 UUID | 整组运行超时，独立复测通过 | ACP 适配器在发送前拒绝 |
| DeepSeek Harness 0.2.2-rc.5 | 提供方缺少凭据 | 初始轮缺少凭据，宿主零次调用；刷新被上一轮阻止 | 重开后的发送被上一轮阻止；适配器报告客户端未声明历史加载能力 | 缺少凭据，无文本 | ACP 适配器在发送前拒绝 |
| Codex 0.173.0-alpha.4.1 | 返回 5 | 两次独立运行中，两个工具各执行一次，回答均含对应 UUID | 同一原生 ID 答出 UUID，活跃线程回放含 UUID | 通过 | 已协商只读，测试文件保持原文，命令最终状态为 failed，宿主授权回调零次 |
| agy 1.5.22 | 返回 5 | 两次独立运行中，两个工具各执行一次，回答均含对应 UUID | 同一原生 ID 答出 UUID，回放含 UUID | 通过 | ACP 适配器在发送前拒绝 |

**Codex 原生历史。** 早期版本为读取历史而恢复活跃线程，触发 active writer 冲突。改用 `thread/read` 并请求返回 turns 后，重开会话和原生历史查询在同一轮真实验收中通过。

**CodeBuddy 工具授权。** 客户端通过 `DeferExecuteTool` 转发 MCP 调用时，适配器从 `rawInput.toolName` 解析工具名供宿主审批。测试仅同意两个指定工具。取消用例在整组运行时触及 75 秒上限，单独用同一提示及断言复测收到文本后取消成功。

**权限与外部条件。** 三个 ACP 客户端的默认适配器都明确拒绝显式只读，临时文件保持原文。该结果只验证不支持时安全退出。Codex 适配器核对协商结果为只读和审批策略 `never`；命令状态未提供操作系统拒绝原因。DSH 在 `deepseek-official` 路线上报告缺少密钥，未调整凭据或配额。未确认轮次的后续发送返回 `Previous native delivery requires host confirmation`。

## 七个主场景的回归入口

| 场景 | 可核验的证据 |
| --- | --- |
| 正常对话 | 独立安装测试从 tarball 启动默认 MCP 桥，宿主收到一次调用，最终回答包含其随机回执。Pi 引文测试核对模型收到的文件名、行号和随机原文，普通 JSON 报告不会再次执行工具。 |
| 接续 | recovery 测试分别检查活跃回执、可核对的原生前缀和不确定尾部；真实客户端的 SQLite 重开及原生历史读取分别记录。 |
| 上层区间压缩 | history 测试检查中段原文保留、嵌套摘要来源、摘要失败及并发冲突。acceptance 在四个 Agent 协议替身和 Pi HTTP 请求中逐一核对前文、摘要、后文及旧原文的移除。 |
| 切换底层 | A→B→A 使用同一本地会话。ACP 替身加载历史时总是给出固定问答，返回 A 必须记录 unverified-tail、创建新原生 ID 并发送完整有效历史；recovery 另用可验证前缀断言只补发后缀。 |
| 工具变化 | 目录、桥接及集成测试核对会话隔离、增删、schema 变化、授权撤回和 SQLite 重开后的版本差异。真实测试要求新增工具返回新回执。 |
| 原生上下文压缩 | integration 和 history 使用模拟事件检查事件归属、无事件时的可观察范围，以及切换后实际交付的有效历史。 |
| 上层 rebase | history 与 integration 核对有效消息、旧版本可追溯、工具执行次数以及跨连接的下一轮输入。 |

## 2026-12-12 干净检出验收

在 Windows、Node.js 26.13.0、npm 11.20.0 上从提交 `824f185` 新建本地克隆，依次执行 `npm ci --prefer-offline --no-audit --no-fund`、`npm run typecheck`、`npm test`、`npm run build` 和 `npm pack --json`。146 项通过，0 项失败，跳过四个真实客户端用例和一个单独由 `AGENT_PASSAGE_LIVE_AGY=1` 启用的 agy 用例。独立项目安装测试通过。包内已核对公开入口、类型声明、MCP stdio 入口、README 和本验证记录。

并发运行真实客户端时，部分测试触及原有 5 秒限时。默认测试命令改用 4 个工作进程及 15 秒用例限时。多个 stdio 服务冷启动也曾触发 SDK 的 3 秒目录发现超时，现将等待完整目录的上限设为 10 秒。目录刷新仍先短暂等待重新列取，超时后重建。

Pi 本地 HTTP 测试还覆盖了同参数不同调用 ID 分别执行、只读工具失败后重开 SQLite 继续对话，以及默认访问级别下只开放只读内置工具。此处未使用线上模型凭据。

## 2026-12-12 · 0.2.0 内置工具和托管搜索

类型检查、构建及完整默认套件通过，188 项通过，5 项真实客户端用例按默认配置跳过。独立项目安装用例通过。原有的 Pi 间接依赖审计仍报告两项中等风险，涉及 `@stablelib/ed25519` 和 `standardwebhooks`。

- `tests/research.test.ts` 用 SDK 公开入口、真实 Pi 包和本地 HTTP 模型替身，验证只读目录有 6 项、读写目录有 11 项，核对 glob、正则行号及闭区间读取的实际工具回传。
- `tests/filesystem.test.ts` 覆盖 CRLF、跨块行范围、并发编辑、禁止移动目录、移动目标竞争、权限和路径边界。写操作仅在同一进程内对同一工作区串行，移动通过硬链接再删除原路径实现，中途异常可能保留两条路径。
- `tests/web.test.ts` 模拟 DNS 和 HTTP，验证解析地址、跳转、超时、大小限制及静态正文提取。本机对 example.com 等域名的 DNS 结果属于保留地址，真实 GET 被公网检查拦截，未取得线上抓取成功的结果。
- `tests/server-search.test.ts` 捕获 7 家服务在 Pi 中序列化后的搜索参数，模拟 Responses 搜索事件和最终文本，并检查摘要不启用搜索。未使用真实供应商密钥，不能用本次结果证明线上模型开通、搜索质量、引用完整性或计费。
