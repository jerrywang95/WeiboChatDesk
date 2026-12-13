# 发布与分享包维护说明

本仓库的历史提交包含早期开发记录；**不要把旧历史直接公开**。公开时请在一个
独立的本地目录创建全新快照（不含旧历史），不要把这里的历史推送出去。

`scripts/make_release.py` 只从**已提交的 Git 树**打包，不读取工作区未跟踪文件、
不读取 `config.json`，也不回落外部爬虫源码。ZIP 根目录为 `WeiboChatDesk/`，
并写入 `RELEASE.txt` 记录所基于的 commit。

Windows 使用下文的 `.bat` 和 `.venv\Scripts\python.exe`；macOS 使用同名
`.command` 和 `.venv/bin/python`，Python 脚本路径使用 `/` 分隔。
macOS 打包命令为 `.venv/bin/python scripts/make_release.py`，也支持 `--ref`。
两端发布包都应包含三个 `.command` 文件与 `scripts/launch_macos.sh`，ZIP 中这些文件
必须保留可执行权限，`.command` / `.sh` 使用 LF 行尾，`.bat` 仍使用 CRLF。

## 维护者操作步骤

1. 确认工作区干净（`git status`），本地 `config.json`、`data/`、`profiles/`、
   `.snapshots/` 等都不应出现在待提交列表里。
2. 公开前自检（均为只读命令，不联网）。下面两条命令**只列出文件名，不打印文件
   内容**，避免把真实凭证打到屏幕上或日志里；需要核对内容时自行打开对应文件：

   ```bat
   git ls-files | findstr /I /R "\.db$ \.sqlite \.env$ \.pem$ \.key$ \.har$ config.json"
   findstr /S /I /M /C:"SUB=" /C:"Bearer " backend\*.py frontend\*.js tests\*.py tests\*.js docs\*.md
   ```

   再人工搜索本机绝对路径（如用户 home 目录）与真实昵称/群名，逐条确认：示例值必须
   明显虚构；真实路径/凭证必须删掉。
3. 跑相关测试：

   ```bat
   .venv\Scripts\python.exe -m unittest tests.test_onboarding tests.test_recall tests.test_send tests.test_demo_isolation
   node tests\frontend_scope.test.js
   node tests\live_photo.browser.test.js
   node tests\merge_layout.browser.test.js
   ```

   浏览器测试会依次尝试 `CHROME_BIN`、Playwright 浏览器目录（`LOCALAPPDATA` 下）、
   常见 Chrome/Edge 安装位置和 `PATH`；找不到会给出明确提示。
4. 提交安全的源码树（**不要提交 `dist/`**），然后打发布标签：
   `git tag -a v0.3.0 -m "v0.3.0"`。**版本号只来自标签**，打包脚本不会猜。
5. 打包：

   ```bat
   :: 先只做检查（敏感路径 / 凭证内容 / 必需文件 / 模块完整性），不生成 ZIP
   .venv\Scripts\python.exe scripts\make_release.py --check
   .venv\Scripts\python.exe scripts\make_release.py --ref v0.3.0
   :: 未打标签的构建会写成 0.0.0-dev，只用于自测，不能发布
   .venv\Scripts\python.exe scripts\make_release.py --version v0.3.0   :: 临时覆盖版本号
   ```

   打包脚本会做四类自检，任何一项失败都**不会**生成发布包：

   - 整棵 Git 树的敏感路径检查（`data/`、数据库、`config.json*`、`*.pem` 等）；
   - 文件内容里的私钥标记与**账号凭证**（`_2A…` gsid、`gsid =` 赋值、`SUB=` Cookie）；
     报错只给文件路径和类型，不打印命中的内容；
   - 必需文件清单（缺文件时区分「工作区有但没提交」和「仓库里没有」）；
   - 包内 import 完整性：入口脚本引用的本地模块必须也在包里，否则解压后必然 ImportError。

   打包完成后默认再做一次**解压自检**：校验 `upgrade-manifest.json` 的哈希、编译所有 `.py`、
   在临时目录里 `import backend.main`（临时配置，不联网）。排障时可用 `--no-verify` 跳过。

5.1 打包会在 ZIP 根目录生成 `version.json` 和 `upgrade-manifest.json`：
   - `version.json`：`{"version":"0.3.0","tag":"v0.3.0","commit":"...","source":"release"}`；
   - `upgrade-manifest.json`：格式版本、版本号、提交号，以及包内每个程序文件的 `size` + `sha256`。
   升级助手只信这份清单：清单外的文件（`config.json`、`data/`、`profiles/`）不会被覆盖，
   清单里一旦出现这些路径会直接拒绝执行。

5.2 升级包约定：
   - `.command` / `.sh` 在 ZIP 内必须是 0755（打包脚本会设置）；升级助手替换时会重新设置
     执行位，回滚时按备份里记录的权限恢复。
   - 升级助手先校验清单，再把将被覆盖的文件和 `config.json` 备份到 `.upgrade-backup-<时间>/`，
     然后替换、跑启动自检。按 Ctrl+C 中断也会回滚；回滚不完整时保留 `.upgrade-pending.json`，
     启动自检（退出码 4）会拒绝启动，直到 `--recover` 成功。
   - 备份、替换、恢复共用同一套真实路径校验：清单路径解析后若经符号链接 / Windows 目录联接
     落到安装目录之外，会在写入前停止。

6. 抽查 ZIP 列表（确认没有 `data/`、`config.json`、数据库、凭证文件），
   解压到干净目录后至少验证：
   - `demo.bat` 能启动并显示示例数据；
   - `setup.bat` 的向导在取消时不会留下 `config.json`；
   - `start.bat` 会先做配置自检；
   - `version.json` 的版本号和提交号与这次发布一致；
   - `python -m unittest tests.test_onboarding tests.test_release tests.test_upgrade` 可通过；
   - 用上一版分享包解压出旧目录，运行 `upgrade.bat` / `upgrade.command` 能升级成功，
     且旧目录的 `config.json`、`data/`、`profiles/` 未被改动。

   macOS 还需在干净目录双击 `demo.command`、`setup.command`、`start.command`
   验证对应流程，并检查带空格的路径、取消配置、`Ctrl+C` 停止服务和退出码。
   自动回归可运行 `.venv/bin/python -m unittest tests.test_macos_launchers tests.test_release`。

## 发布到 GitHub Releases

应用内「检查更新」读的是 `GET /repos/jerrywang95/WeiboChatDesk/releases/latest`，
它只看**最新正式版**（draft / prerelease 不算），下载按钮取该 Release 里
`WeiboChatDesk-share-*.zip` 的附件地址。所以每次发版：

1. 打 tag 并推送：`git push origin v0.3.0`；
2. 用该 tag 打包（见上）；
3. 在 Releases 页面用这个 tag 建 Release，**把 `dist/WeiboChatDesk-share-*.zip`
   作为附件上传**，正文粘贴 CHANGELOG 对应段落；
4. 发布后再打开旧版客户端，左下角「版本」→「检查更新」应提示新版本并能下载。

tag 不推送、或 Release 没传 ZIP 附件时，客户端只会看到“已是最新版本/打开发布页”，
不会有可供升级助手使用的官方包。

客户端的更新检查始终校验证书（不受微博连接 `tls_verify` 影响），只接受官方仓库
`https://github.com/jerrywang95/WeiboChatDesk/releases/...` 的 HTTPS 链接；演示模式完全不联网。

## 公开快照

在本仓库之外新建空目录，只复制发布包里的内容（或从本 ZIP 解压），初始化新的
Git 仓库后再发布。这样旧提交（含开发期样例）不会被带出去，也无需改写本仓库历史。
