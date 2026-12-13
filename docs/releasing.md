# 版本管理与 GitHub 发布

版本号以 `package.json` 为准。仓库通过 [GitHub Actions](https://github.com/shineai-dev/agent-passage/actions/workflows/ci.yml) 验证源码。推送版本标签后生成 **GitHub Release 草稿**，由维护者核对后决定是否公开发布。npm 由维护者手动发布。工作流不执行 npm 发布，也不使用 npm 发布凭据。

## 一次性检查

- 远端为 `shineai-dev/agent-passage`，默认分支为 `main`。用 `git remote -v` 和 `git status -sb` 确认当前分支及工作区。
- 在仓库 Actions 页面确认允许执行本项目工作流。普通验证任务仅请求读取仓库的权限。标签触发的草稿任务单独请求 `contents: write`，使用 GitHub 提供的短期令牌。
- 维护者应确认当前提交可以分发。检查凭据、样例数据、许可证、依赖审计和 [验证记录](verification.md)。默认 CI 不使用真实客户端账号。

## 更新版本

修复缺陷通常增加补丁号，增加兼容功能通常增加次版本号。当前处于 `0.x`，可能影响现有调用方的改动要在 [CHANGELOG.md](../CHANGELOG.md) 提供迁移说明。

```powershell
npm version patch --no-git-tag-version
```

这会同步更新 `package.json` 和 `package-lock.json`。在更新记录中添加与版本一致的二级标题，例如 `## 0.2.1`，更新 README 中的安装示例。将版本改动与对应功能一同提交并合入 `main`。

## 发布前验证

发布前检查 [Security](../.github/workflows/security.yml) 的结果。推送、PR、手动触发及每周一都会运行。密钥检查覆盖当前提交可达的 Git 历史与完整文件快照，隐私检查覆盖当前跟踪文件中的敏感文件名、邮箱、疑似手机号、用户主目录和越出仓库的相对文档链接。依赖审计在高危及以上级别失败。工作流在推送后运行，不能阻止第一次上传。

本地可运行 `node scripts/check-privacy.mjs`、`gitleaks git --log-opts=HEAD --redact=100 --ignore-gitleaks-allow .` 和 `npm audit --audit-level=high`。先将需要检查的新文件加入 Git。历史误报只允许按已核实的单条指纹排除，禁止整类忽略测试目录。发现真实密钥先撤销或轮换，避免在日志或工单中粘贴原值。

在干净检出中执行以下命令，避免旧构建产物进入安装包。

```powershell
npm ci
npm run verify
npm audit --omit=dev
```

`verify` 按顺序检查类型、运行默认套件、构建和执行 `check:pack`。后者检查版本、Apache-2.0 声明、变更记录、包内容和标签一致性，并生成 `release/agent-passage-<版本>.tgz` 和相应的 `.sha256`。该目录不进入 Git。依赖审计结果需按实际影响评估，避免自动执行破坏性升级。

## 生成 GitHub Release 草稿

先确认 `main` 的 GitHub CI 已通过。下列命令会推送一个新的版本标签，只在决定发起发布时执行。不要移动已分发的标签。

```powershell
git switch main
git pull --ff-only origin main
if ($LASTEXITCODE -ne 0) { throw "无法更新 main" }
if (git status --porcelain) { throw "工作区有未提交改动" }
if ((git rev-parse HEAD) -ne (git rev-parse origin/main)) { throw "当前提交与远端 main 不一致" }
$tag = 'v' + (Get-Content package.json -Raw | ConvertFrom-Json).version
git tag -a $tag -m "AgentPassage $tag"
if ($LASTEXITCODE -ne 0) { throw "请检查标签是否已存在" }
git push origin "refs/tags/$tag"
```

标签会再次运行 Linux 和 Windows 检查。所有组合通过后，草稿任务下载 Linux Node 26 产生的安装包、校验 SHA-256，并附上安装包与校验文件。在 [Releases](https://github.com/shineai-dev/agent-passage/releases) 检查草稿，按更新记录补充说明，确认后再点 **Publish release**。仅手动运行 CI 不生成草稿。

## 使用方校验

将两个附件下载到同一目录，在 PowerShell 中检查摘要是否相符，再安装本地包。

```powershell
$file = 'agent-passage-0.3.0.tgz'
$expected = ((Get-Content "$file.sha256" -Raw) -split '\s+')[0]
if ((Get-FileHash $file -Algorithm SHA256).Hash -ne $expected) { throw "SHA-256 不匹配" }
npm install "./$file"
```

若标签流程失败，先看失败的矩阵任务和检查日志。已有同名草稿时先核对草稿及附件，避免重复创建。若发布后发现问题，保留原标签和发布记录，修复后使用新版本。

## 手动发布 npm

确认版本尚未发布，在干净的目标提交运行以下命令。公开包中的文件可被任何人下载，即使源码仓库为私有。

~~~powershell
$registry = 'https://registry.npmjs.org/'
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$file = "./release/agent-passage-$version.tgz"
npm whoami --registry=$registry
if ($LASTEXITCODE -ne 0) { throw "请先登录 npm" }
npm run verify
if ($LASTEXITCODE -ne 0) { throw "验证失败" }
npm publish $file --access public --tag latest --registry=$registry --dry-run
~~~

核对账号、版本、文件清单和目标标签后，发布刚检查的同一个文件。按 npm 提示在浏览器完成二次验证。

~~~powershell
npm publish $file --access public --tag latest --registry=$registry
npm view "agent-passage@$version" dist.integrity dist-tags --registry=$registry --prefer-online
~~~

在空目录安装该版本并运行 README 无密钥示例。请求超时先查询注册表，已发布版本不能覆盖，修复时升版。
