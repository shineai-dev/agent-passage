# 更新记录

版本号与 `package.json` 对应。公开版本见 [npm](https://www.npmjs.com/package/agent-passage?activeTab=versions)。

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
