# AgentPassage 开发指南

[English](AGENTS.md) · **简体中文**

本文件适用于整个仓库。开发 SDK 时先读本页，再按改动范围查代码与测试。只需将 SDK 接入应用时，直接读 [中文接入指南](README.zh-CN.md)。

## 项目边界

AgentPassage 是嵌入 Node.js 应用的 TypeScript ESM 会话 SDK。应用拥有业务流程、凭据、工具实现、授权策略和摘要范围。SDK 管理消息、执行后端、工具交付、版本、取消和恢复。一场面试可以始终使用一个本地会话。不要把面试轮次或学习章节写入核心。

- [原始需求](docs/requirements.md) 记录产品动机，[技术设计](docs/technical-design.md) 解释关键决策和七个主场景，[验收记录](docs/verification.md) 区分模拟测试与真实客户端结果。
- 对外契约从 [src/index.ts](src/index.ts) 开始核对，结合实现和测试判断现有行为。旧计划和设计里的示例可能早于实现。发现偏差时明确标出，改动公开行为时同步 README 和回归测试。
- 本仓库只交付 SDK。未经要求不修改消费项目、不发布 npm 包、不调整用户的 Agent 登录和全局配置。

## 工作入口

在仓库根目录使用 Node.js ≥ 22.19、npm 和锁文件。先运行 `git status -sb`，保留用户及其他 Agent 的改动。依赖未安装或锁文件变化时运行 `npm ci`。

```sh
git status -sb
npm run typecheck
npx vitest run tests/recovery.test.ts tests/integration.test.ts --testTimeout=15000
npm test
npm run build
npm pack --dry-run
git diff --check
```

选择与任务相关的测试替换第二行。`typecheck` 只检查 `src`，不能代替测试。默认套件包含打包和临时消费项目安装，可能需要 npm 缓存或联网。仓库没有单独的 lint 或 format 命令。构建产物在 `dist/`，不要直接修改。不要提交数据库、日志、安装包、凭据、`node_modules/` 或 `.superpowers/`。

## 模块地图和调用关系

| 入口 | 职责 | 修改前先看 |
| --- | --- | --- |
| `src/index.ts`、`src/sdk.ts` | 包根导出，连接注册与租用，Session 句柄，发送、取消、关闭、调试授权 | `tests/sdk.test.ts`、`tests/integration.test.ts` |
| `src/runtime.ts`、`src/session/tool-registration.ts` | 默认适配器和工具装配，会话工具分步校验、持久化与生效 | `tests/sdk-tool-registration-atomicity.test.ts` |
| `src/session/turn.ts`、`binding-journal.ts`、`operations.ts` | 请求所有权、进度、交付回执、工具副作用与核实 | `tests/turn.test.ts` |
| `src/session/bindings.ts`、`runtime-tools.ts`、`permissions.ts` | 选择复用、恢复或重建，按轮固定目录，运行时授权 | `tests/recovery.test.ts`、`tests/integration.test.ts` |
| `src/session/history.ts`、`compaction.ts`、`rebase.ts`、`src/debug.ts` | 有效历史、历史归档、摘要来源、原生回放 | `tests/history.test.ts` |
| `src/store/{types,memory,sqlite}.ts` | 存储接口、事务语义和两个实现 | `tests/store.test.ts` |
| `src/adapters/{types,process,acp}.ts` | 后端契约、JSON-RPC 子进程、通用 ACP 会话 | `tests/acp.test.ts` |
| `src/adapters/{codebuddy,deepseek-harness,agy,codex}.ts` | 客户端启动和协议差异，Codex 走 app-server | `tests/{acp,agy,codex}.test.ts` |
| `src/adapters/{native-storage,codex-section}.ts` | 原生目录策略和 Codex 分组绑定 | `tests/{native-storage,codex}.test.ts` |
| `src/api/{pi,server-search}.ts` | Pi 模型选择、流事件、结构化工具循环、服务端搜索映射 | `tests/{pi,server-search,research}.test.ts` |
| `src/tools/` | 注册合并、目录哈希、校验执行、文件与网页能力 | `tests/{catalog,filesystem,web}.test.ts` |
| `src/mcp/{host,stdio,server,sync}.ts` | 宿主与 stdio 桥、工具调用和目录同步 | `tests/mcp.test.ts`、`tests/acceptance.test.ts` |

同一行省略目录的文件与该行前一个文件同目录。大括号表示一组文件名。

```text
应用 → createAgentPassage → openSession → session.send
                                         ├─ TurnJournal ↔ SessionStore
                                         ├─ SessionTools → ToolRegistry → 目录快照
                                         ├─ prepareBinding → AgentConnection → NativeSession.run
                                         │   ├─ Pi → 供应商 API → 结构化函数调用
                                         │   └─ ACP / Codex → 原生能力 + MCP stdio → 宿主
                                         └─ BindingJournal → 原子提交消息、操作证据和绑定回执
```

两个后端调用宿主工具时都走校验、授权与操作记录。底层 Agent 自带的工具和供应商托管的搜索在各自后端执行。不要把后端的所有活动都当作 SDK 已经记录或能够撤销的操作。

## 必须保留的设计约束

### 插件自检

本机发现使用 `AgentPlugin.kind` 和 `detect({config, signal})`，客户端差异留在适配器。响应取消，关闭临时进程，不能凭握手成功推断已登录。自检不发提示词、不创建会话。查询模型只有显式允许 `allowSessionCreation` 才可开会话。API 插件标记 `type: "api"`。离线测试使用 `autoDetect: false`，除非所有探测目标都由替身提供。发现回归见 `tests/discovery.test.ts`。

### 所有 Agent 的原生会话存储

原生会话操作只走 ACP、Codex app-server 等客户端接口。禁止直接扫描、解析或修改客户端的会话文件和数据库。协议没有提供的能力标记为不支持。SDK 自己的历史和分组映射仍可使用。见[待办](docs/backlog.md)。

1. 创建 SDK 必须传 `directory`，推荐每个应用使用稳定的私有目录，如 `~/.interview-demo`。统一解析根路径，按 `<directory>/<kind>` 分配子目录。不得用连接 ID、模型名、业务输入拼路径。此目录管理 Agent 数据或分组绑定。保持真实 `workspace`、ACP `cwd`、业务 `projectId` 和 `store` 各自的含义。
2. 新增 Agent 时先验证跨进程恢复原生 ID 和历史内容，再选择隔离方式。优先只改会话存储，其次使用能保留登录的独立配置目录，再考虑客户端原生分组。分组可见，不能声称隐藏。禁止用临时会话、删除历史、归档或把业务工作区改为配置目录代替持久化隔离。
3. 当前默认策略为 Codex 原生 Section，CodeBuddy 独立配置目录，DSH 仅覆盖会话日志，agy 使用独立数据目录。不得修改全局配置、复制凭据或改宿主进程环境。先检查登录、模型、Skills、MCP、长期记忆、附件和索引的实际共享范围。记录每个适配器的限制。
4. SDK 层通过 `getNativeSessionPlan` 解析策略，适配器负责执行。自定义适配器可声明 `nativeSessionStrategy`，在 `connect` 消费 SDK 提供的 `config.nativeSessions`。明确要求的能力不可用时必须报错。主会话、恢复、重建、独立摘要和调试读取遵循相同策略。存储位置或模式变化时不得盲用原生 ID。
5. 修改时核对 `src/adapters/native-storage.ts`、`codex-section.ts`、`src/sdk.ts`，回归 `tests/native-storage.test.ts` 和各协议测试。分开验证同目录重开、异目录隔离、默认客户端可见性、工作区不变以及凭据复用。仅恢复同 ID 无法证明原生历史完整。同步更新 README 与技术设计。

### 会话与交付

1. 本地身份为 `(projectId, sessionId)`。同一业务会话按 `connection.id` 分别绑定原生 ID。切换后端不分裂业务历史。`kind` 是适配器类型，不是绑定键。
2. `openSession` 返回本地句柄，原生会话可延迟到发送时建立。一次业务请求由会话、请求 ID、连接和原文共同校验。已完成请求应返回已保存结果；同 ID 不可悄悄变更输入或连接。
3. 同一会话限制并发写轮次。保留 Store 修订校验、请求租约和心跳。进程内布尔标记无法处理多句柄或多进程竞争。成功轮次先持久化完成结果并释放请求，再通知 `turn-end` 回调。关闭时清理会话、桥接、子进程、监听器和租约，处理打开与关闭交错的情况。
4. 分开记录已发、已确认和完成。只有连续有效的回执或可核对的原生历史前缀才能支持增量补发。原生 ID 存在、消息数相同或恢复 RPC 成功都不足以证明前缀一致。有反证时重建并交付有效历史。未决写入或未确认发送必须先核实。
5. `revision` 处理存储层条件更新，`historyVersion` 标识有效历史版本。不要用后者替代前者。一次逻辑更新涉及的消息、绑定、归档和元数据必须原子可见。自定义 Store 要正确处理同一批中先删除再 upsert 同 ID 的情况。

### 工具、权限与安全

- SDK 级和 Session 级的 `builtin`、`project` 分别合并，拒绝同名冲突。注册先校验整批，再持久化，成功后才提交内存实现。只有可序列化的定义和记录能进入数据库。重启后缺失会话工具实现应明确报错。
- Pi 获得内置工具和项目工具。Agent 只经 SDK 的 MCP 桥获得项目工具。调用来自结构化协议。普通回答即使含 `tool_calls` 字段也不得执行。历史里的工具证据仅供重放为数据。
- 每轮固定一份可见目录。哈希比较公开定义和实际权限，不能只比名称。区分预期目录、已通知、客户端完成列取和真实调用成功。刷新失败时按能力重连或重建，不能把上轮授权带给迟到调用。
- 写工具声明 `minimumAccess: "write"`。执行前再次校验 schema、访问策略、会话及轮次。拒绝未知授权请求。省略 `access` 时的宿主只读筛选不能当成原生沙箱。显式要求原生隔离时验证协商结果。
- 有副作用的操作先落未决记录，再执行。回执丢失时依赖宿主 `lookup` 核实，不能凭超时推断失败并重做。独立的 Pi 调用 ID 不因参数相同而合并。失败的只读调用不应留下未决写入。
- 文件操作限制在真实工作区，覆盖相对路径、越界、链接、并发、取消和大小上限。网页抓取逐跳验证目标并固定连接地址。不要为通过本地测试放宽保留地址、TLS、重定向或超时检查。
- Pi 的 `webSearch` 默认关闭，按 provider 和 API 联合选择映射。不能仅凭兼容端点猜测能力。摘要不启用服务端搜索。不要将密钥、授权头或真实用户对话写入测试、日志或提交。

### 历史改写

- 只在空闲且无未决操作时压缩或 rebase。压缩范围为闭区间，保留项必须在区间内，工具调用与结果成对处理。默认摘要使用独立只读会话和空宿主工具集。生成或提交失败不能改变当前历史。
- 成功改写后归档旧版本、淘汰旧绑定、防止旧原生 ID 再次接管。原文与摘要来源只通过调试路径追溯。重建基于新有效历史，不能把归档原文重新发回模型。
- rebase 保留锚点，必要时展开跨锚点摘要。校验操作 ID 与预期版本。历史回退不撤销已发生的外部写入。原生自动压缩单独作为可观察事件，未观察到事件不代表没发生。

## 新增能力时怎么改

| 任务 | 最小改动路径和验收 |
| --- | --- |
| 新增 Agent | 优先复用 `createAcpAdapter`。其他协议实现 `AgentAdapter → AgentConnection → NativeSession`。只声明可兑现的能力，校验终态和取消。内置后端加入 `runtime.ts` 并按需从 `index.ts` 导出。使用 `tests/fixtures/` 模拟失败与恢复 |
| 新增工具 | 在 `src/tools` 定义 schema、读写权限、结果上限和取消，接入 `runtime.ts`。验证只读、读写、重名、会话隔离、工具变化和 Pi 实际回传。业务专用工具留给应用 |
| 新增搜索映射 | 先查供应商官方协议与 Pi 发送格式。用本地 HTTP 端点验证最终请求体、与函数工具共存、未知组合拒绝以及摘要禁用 |
| 修改存储 | 先更新契约测试，内存与 SQLite 一起验证。检查旧数据、跨项目隔离、并发冲突、失败回滚、重开和删除语义 |
| 改公共 API 或打包 | 同步 `src/index.ts`、类型、README 和独立安装测试。确认 tarball 包含类型声明与 `dist/mcp/stdio.js`，消费项目不能依赖源码路径 |

## 编码与交付

- 沿用 `tsconfig.json` 的严格模式、NodeNext 和 ESM。相对导入写 `.js`，类型用 `import type`。处理缺失字段和数组越界，外部输入从 `unknown` 开始校验。不要用广泛的类型断言或关闭编译选项掩盖问题。
- 新代码沿用邻近模块的命名、双引号及缩进。协议差异留在适配器，运行状态留在 session，持久化细节留在 store。注释解释难以从代码推断的理由。默认入口 `README.md` 和 `AGENTS.md` 使用英文，示例、链接及正文同步更新对应的 `README.zh-CN.md` 和 `AGENTS.zh-CN.md`。其他文档使用英文文件名，已有设计与验收记录使用中文。
- 修复缺陷先写能复现的测试。使用临时工作区、合成数据和隔离数据库。竞态测试以明确的事件或同步点驱动，避免靠固定休眠碰运气。
- 涉及会话核心时回归正常对话、续接、区间压缩、A→B→A、工具变更、原生压缩、上层 rebase。检查取消、权限撤回、窗口不足、进程退出和未决副作用对相关路径的影响。
- 真实联调使用已授权客户端，可能计费或写入本机历史。命令见 [README 验证章节](README.zh-CN.md#验证)。报告中分清单元测试、协议替身、独立安装和真实联调，标出未验证部分。不要把一次工具发现当成端到端执行成功。
