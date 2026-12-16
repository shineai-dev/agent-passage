# 更新记录

版本号与 `package.json` 对应。公开版本见 [npm](https://www.npmjs.com/package/agent-passage?activeTab=versions)。

## 0.5.0

- Added explicit session deletion, project storage statistics and manual SQLite compaction. Native deletion is opt-in and reports each binding separately. Codex may delete child threads. No automatic cleanup runs.
- 新增主动删除会话、项目存储统计和手动回收 SQLite 空间。原生删除需要显式开启，按绑定分别返回结果。Codex 可能连带删除子线程。没有自动清理。

## 0.4.0

- Discover local agents, subscribe to detection events, and query connection or session model catalogs. Use the exported kind constants to identify adapters. Startup checks can launch local clients. Set `autoDetect: false` to opt out.
- 新增本机 Agent 发现、检测事件、连接与会话模型目录，以及标识插件的常量。默认启动时可能运行本地客户端，可用 `autoDetect: false` 关闭自动检测。
- Both integration guides ship with a runnable service example. Summary prompts now delimit escaped history and retain read-only permission checks.
- 安装包包含中英文新服务接入指南和可运行示例。摘要提示词对历史内容转义并划定边界，保留只读权限检查。

## 0.3.1

- English is now the default for README and AGENTS. The npm package includes both the English and Simplified Chinese READMEs. The SDK API is unchanged.
- README 和 AGENTS 默认使用英文，保留简体中文版及双向链接。npm 安装包包含两种语言的 README，安装测试会分别运行离线示例。SDK 接口保持不变。

## 0.3.0

- 迁移时为每个 `createAgentPassage` 调用添加必填的 `directory`，例如 `"~/.interview-demo"`。业务数据库仍使用原来的 `store` 路径。新版不迁移旧的原生会话。
- Codex 默认绑定到专用分组。CodeBuddy、DeepSeek Harness、agy 默认按 Agent 分目录保存原生数据。可用 `nativeSessions: { mode: "shared" }` 继续使用客户端原存储。
- 新增 `getNativeSessionPlan` 查询和自定义适配器的 `nativeSessionStrategy` 声明。

## 0.2.0

- 首个 npm 发行版，支持 `npm install agent-passage`。
- Pi 直连增加文件编辑、目录管理、Glob 文件查找、正则内容搜索和按行范围读取。保留旧的 `search_files.query` 与 `read_file.offset/limit`。
- 增加公网网页抓取和静态正文提取，限制大小、时长、重定向和目标地址。
- 新增按供应商和协议映射的 `webSearch` 配置，默认关闭。搜索由供应商执行。
- 支持同一进程内按工作区串行写入，修复并发编辑丢失、移动文件覆盖和 Windows 行尾匹配问题。
- 补充接入指南、开发约束、Apache-2.0 协议和 GitHub 发布检查。

## 0.1.0

- 提供持久会话、SQLite 与自定义 Store，支持切换后端、恢复、取消、压缩、历史回退和调试。
- 支持 CodeBuddy、DeepSeek Harness、Codex、agy CLI 和 Pi 直连，自定义后端可实现 `AgentAdapter`。
- 支持内置工具、项目工具、MCP stdio 桥、权限回调和未决写入核实。
