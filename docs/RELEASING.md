# 构建、测试与发布

面向维护者。安装和使用请参阅[桌面版指南](https://github.com/jerrywang95/WeiboChatDesk/blob/main/desktop/README.md)或[网页版指南](WEB.md)。

## 版本与源码

同一正式版本使用一个 Git 标签和一个 GitHub Release，分别提供两个附件。以下命令以 `v0.6.0` 为例，发布新版本时替换为目标版本号。

| 项目 | Python 网页版 | Rust 桌面版 |
| --- | --- | --- |
| 构建来源 | `scripts/make_release.py` 从指定 Git 提交读取文件 | `desktop/package-native.ps1` 从当前工作区构建 |
| 版本来源 | 正式标签，或显式传入 `--version` | 桌面端与核心的 Cargo 版本、Tauri 配置、登录页、安装包版本参数 |
| 发布文件 | `WeiboChatDesk-share-0.6.0-Python.zip` | `WeiboChatDesk-0.6.0-Native-Offline-x64.exe` |

1. 检查提交内容，排除账号凭证、密钥、个人配置、真实聊天记录、截图中的隐私数据和内部报告。不要把本地私有仓库的历史直接公开。
2. 对齐两个 Cargo 清单和锁文件、`desktop/tauri.conf.json`、`desktop/ui/index.html`、打包脚本默认值、首页下载链接及更新日志。
3. 用同一提交构建和测试。网页版打包不会包含未提交的改动，桌面版则会读到这些改动，建议使用干净的检出目录。

## 构建网页版

在项目根目录执行。Windows 示例使用项目虚拟环境，macOS 将解释器换成 `.venv/bin/python`。

```powershell
.venv\Scripts\python.exe scripts/make_release.py --check --ref v0.6.0
.venv\Scripts\python.exe scripts/make_release.py --ref v0.6.0
```

- `--check` 只进行预检。脚本检查敏感路径、入包内容、必需文件和本地模块依赖。仍需人工审查公开内容。
- 正式打包会在 `dist/` 生成带时间和提交号的 ZIP。上传前可以重命名为表中的文件名，保留 `WeiboChatDesk-share-` 前缀。无正式标签且未指定版本时会生成开发版。
- 包内的 `version.json`、`RELEASE.txt` 和 `upgrade-manifest.json` 用于版本识别与升级校验。脚本默认会解压检查文件哈希、Python 语法和入口模块导入。不要把 GitHub 自动生成的源码 ZIP 当成升级包。
- 检查 Windows 批处理文件使用 CRLF，macOS 的四个 `.command` 入口和 Shell 脚本使用 LF 并保留执行权限。

## 构建桌面版

在 Windows x64 上准备 PowerShell 7、Rust stable MSVC、Visual Studio C++ Build Tools 和 WebView2。桌面壳负责窗口和登录，`native.exe` 提供本地聊天服务，`storage.exe` 管理数据迁移。

- NSIS 3.13 放在 `desktop/target/tools/nsis-3.13/`。
- 按 `desktop/package-native.ps1` 的文件清单准备 `desktop/target/codec/` 下的 FFmpeg、dav1d 和许可文件。首次准备可使用 `desktop/prepare_media.py`，需要 Python 开发环境、Git Bash 和支持 zstd 的 tar。
- 先准备 Cargo 依赖。打包脚本使用锁文件并离线编译。请使用原生打包脚本，旧的 `desktop/package.py` 会附带 Python 运行环境。

```powershell
cargo fetch --locked --manifest-path desktop/Cargo.toml
cargo fetch --locked --manifest-path desktop/core/Cargo.toml
./desktop/package-native.ps1 -Version 0.6.0
```

输出位于 `desktop/out/rust/`，包含安装包、对应的 SHA256 文件及可直接运行的 `WeiboChatDesk/` 目录。测试免安装版本时保留整个目录。

## 回归与验收

完整测试需要仓库源码。Windows 下使用已安装项目依赖的 Python 环境、Rust 和 Node.js。浏览器测试建议指定独立的 Chromium Headless Shell，运行前确认文件路径有效。

```powershell
$env:PYTHONUTF8 = "1"
.venv\Scripts\python.exe -m unittest discover -s tests -t .
cargo test --manifest-path desktop/core/Cargo.toml --release --locked
cargo test --manifest-path desktop/Cargo.toml --release --locked
node desktop/test_restore.js
```

```powershell
# 先将 CHROME_BIN 设置为实际的无界面浏览器可执行文件路径
if (!$env:CHROME_BIN -or !(Test-Path -LiteralPath $env:CHROME_BIN -PathType Leaf)) { throw "请指定 Headless Shell 路径" }
if ((Split-Path $env:CHROME_BIN -Leaf) -notmatch '^(chrome-headless-shell|headless_shell)(\.exe)?$') { throw "请使用 Headless Shell" }
foreach ($test in Get-ChildItem tests/*.test.js) {
    node $test.FullName
    if ($LASTEXITCODE) { throw $test.Name }
}
```

- **网页版**　用解压的分享包检查演示、首次配置、启动和停止。用旧版测试目录核对升级、自检失败回滚和中断恢复。分别验证 Windows 与 macOS 入口。
- **桌面版**　用临时目录和模拟账号验证全新安装、覆盖安装、迁移、回滚、卸载保留数据。安装检查可参考 `desktop/test_native_install.py`。桌面示例和界面测试分别见 `desktop/test_native_demo.py`、`desktop/test_native_browser.py`。对照本地构建产物核验安装包中的程序和媒体文件。
- **联网验收**　单独记录扫码恢复、断线补收、跨设备撤回与表态、附件上传、官方收藏和 AI 服务的实测范围。发送、删除和同步官方收藏会影响真实账号，请使用专用测试账号。

## 发布到 GitHub

1. 推送经过检查的源码与对应标签。在同一 Release 草稿上传两个成品，另附包含两份文件哈希的 `SHA256SUMS.txt`。可用 PowerShell 的 `Get-FileHash -Algorithm SHA256` 核对。
2. 说明适用平台、运行要求、升级步骤、签名状态和已知限制。预发布使用 Pre-release，正式版发布后检查 Latest 指向。
3. 从公开链接重新下载两个成品，与本地 SHA256 比对。确认仓库首页的文件名与 Release 附件一致。
4. 两版都查询 GitHub 最新正式版。网页版从附件中选择 `WeiboChatDesk-share-*.zip`，桌面版提供发布页入口。分别验证「设置 → 账号与关于」中的更新提示。

## 维护文档

[文档目录](README.md)按用途组织。界面功能写在[功能指南](FEATURES.md)，平台操作放到各自的使用指南。发布说明记录该版本的下载与限制，历史变化记入[更新日志](CHANGELOG.md)。网页版压缩包不包含 `desktop/`，跨目录引用桌面说明时请使用仓库链接。
