# WeiboChatDesk · Windows 桌面版

[下载 0.6.0 离线安装包](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.0/WeiboChatDesk-0.6.0-Native-Offline-x64.exe) · [升级与已知问题](../docs/0.6.0.md) · [返回项目首页](../README.md)

## 安装与升级

- **首次安装**　需要 Windows x64 和 Microsoft Edge WebView2 Runtime。运行安装包，选择程序目录和独立的聊天数据目录。
- **从旧版升级**　从托盘退出程序，关闭演示窗口并备份数据。覆盖安装到原程序目录，保留原数据路径。新旧版本共用快捷方式和卸载入口。
- 当前安装包没有代码签名或桌面自动升级。请勿使用旧网页版本的 upgrade.bat 覆盖桌面安装目录。

## 登录与切换账号

- 初次使用选择「微博扫码登录」，用手机微博扫码确认并选群。下次启动自动验证上次使用的账号，有效且原选群均可用时直接进入聊天。未选过群或部分群不可用时进入选群页。可取消恢复或通过托盘主动返回登录页切换账号。
- 「体验示例群聊」只载入演示数据。也可从开始菜单打开「WeiboChatDesk Demo」（`WeiboChatDesk.exe --demo`），此入口只支持离线演示，关窗即退出。
- 支持保存多个微博账号：欢迎页「已保存的账号」列出本机登录过的账号，点一下即可切换；「添加账号（扫码登录）」会为该账号分配独立的 WebView2 登录目录。聊天页左下角「切换账号」或托盘「切换账号 / 返回登录页」可关闭当前聊天并回到账号选择页；各账号的聊天记录、设置互不混用。账号登录失效时点击会提示重新扫码。
- 关闭聊天窗口会隐藏至托盘。左键托盘图标恢复窗口，右键可切换账号或退出。切换账号前请先保存未发送的草稿。需要彻底退出登录时点欢迎页底部「清除已保存的账号登录状态」（只清登录状态，保留本地聊天记录）。

## 聊天数据与备份

- 安装时依次选择程序目录和独立的聊天数据目录。默认数据路径为 `%LOCALAPPDATA%\app.weibochatdesk.desktop`，自定义后此处保留定位文件与实例锁。各账号数据位于所选目录的 `account-编号` 子目录，网页版的库和配置不会自动导入。
- 更换数据位置时先从托盘退出并关闭独立演示窗口，重跑安装包，选择另一个空目录。复制校验通过后，原位置保留 `WeiboChatDesk-backup-*` 备份，含登录资料，请妥善保管。确认新目录可用后可自行清理。请保持数据磁盘在线。卸载默认保留数据，确认删除仅清理当前目录中的应用数据，备份不受影响。
- 卸载时可独立选择是否清理已验证归属的历史迁移备份（默认保留，静默卸载不删除；`WeiboChatDesk-backup-*` 备份带归属标记与 `desktop-backups.json` 登记，名称相似或无法确认归属的目录不会自动删除）。

## 消息显示与文件预览

<details>
<summary>查看详细说明</summary>

- 「消息呈现」面板：顶部「减弱 / 加强」左右标签页；减弱页内的每个小类用平铺档位滑槽（原文 / 胶囊 / 精简 / 折叠 / 隐藏）直接点选，系统消息默认胶囊、红包感谢语默认精简、早安 / 晚安默认折叠；新增 5 个消息展示优化开关（链接卡片化 / 引用解析 / 文本增强 / 系统模板 / 媒体卡片化，默认开，关闭后保留官方基础外观）；顶部预览同时展示「原文（接口原始内容）」与当前档位效果；按发言人黑名单与呈现共用同一套五档（默认隐藏），设置入口就在减弱页（合并视图也能直接切换要设置的群，成员行同样用档位条），「添加 / 移除成员…」打开成员选择框；优化消息旁提供「原文」入口，弹窗可查看原文文本与原始 JSON；加强页含防撤回、群主橙色气泡、桌面通知与按群提醒规则。工具栏不再重复放精简、防诈、通知、黑名单等单独按钮。撤回消息默认保留原文（防撤回），可在面板关闭改为原位显示「某某某 撤回了一条消息」。人名颜色默认深灰。点开大图前的加载提示改为缩略图内进度线 + 小胶囊，随消息滚动，不再使用固定半透明遮罩。
- 文件卡片：浏览器能直接显示的本地文件（图片/文本/HTML/PDF 外的可预览类型）在独立预览窗口打开，其它类型交给系统默认程序；在线文件先另存到本机。以文件消息发送的图片（png/jpg/gif/webp/bmp）与官方客户端一致，直接按图片消息展示。实时消息通知通过 Windows 原生 Toast 弹出（走系统通知/勿扰设置），点击通知会跳回对应消息；开始菜单快捷方式需带 AppUserModelID，程序启动时会自动补齐。

</details>

## 账号与数据保护

<details>
<summary>查看详细说明</summary>

- 切换账号会严格校验上游识别出的实际 UID 与所选账号一致；不一致时中止切换并提示重新扫码，不覆盖账号配置。
- 微博官方页面使用桌面版专属 WebView2 登录目录（每个已保存账号一个独立登录 profile；`accounts.json` 只记录 UID、昵称与目录名，不保存 Cookie）。服务仅从父进程的标准输入接收本次会话，登录凭证不写入桌面版配置文件、消息数据库或命令行。未启用云端同步。
- 清除登录状态后账号清单立即清空并可靠落盘；即使个别 WebView2 登录目录暂时被占用，也不会再自动恢复旧账号。待清理任务持久化在 `pending_profile_cleanup.json`，重启只重试明确记录的项目，并校验目录实例标记避免误删复用目录。
- 数据归属统一按 `ConfirmedOwned / Unknown` 判定：程序创建的登录目录写入 `.webochatdesk-owner.json` 版本化标记；已登记账号与真实 WebView2 结构可确认旧数据；`login-webview-personal`、普通 `shell/preview/offline` 同名目录、仅含用户文件的目录等无法确认归属的路径一律保留、不迁移不删除。账号清单损坏/不可读时保留原文件、停止自动恢复与清理并给出提示，有效备份可恢复。
- AI 服务 Key 与来源（协议 + 主机 + 端口）绑定：同一来源改模型/路径可沿用，改来源后旧 Key（包括环境变量/密钥文件）自动停用，需重新填写或明确重新绑定；非本机明文 HTTP 禁止发送 Key。

</details>

## 构建原生安装包

Windows x64 客户端由 Tauri、Rust 本地服务和 WebView2 组成。正式账号和示例群聊都通过同一个 native.exe 提供本地 HTTP 和 WebSocket 服务。桌面程序通过子进程标准输入传递会话和选群信息，子进程在父进程关闭管道时停止。安装包中还包含负责迁移数据目录的 storage.exe 和本地媒体工具 FFmpeg。安装及运行无需 Python。

原有 HTML、CSS 和 JavaScript 界面嵌入 Rust 可执行文件。独立网页版、旧版兼容测试和差异测试仍使用仓库中的 Python 代码。默认 Cargo 构建不启用 bridge 特性。旧版 package.py 打包脚本会附带 Python 文件，请用下方的原生构建命令。

安装版运行 `out/rust/WeiboChatDesk-0.6.0-Native-Offline-x64.exe`。便携版运行 `out/rust/WeiboChatDesk/WeiboChatDesk.exe`，请保留同目录的运行文件。系统需有 Microsoft Edge WebView2 Runtime。


使用 Windows x64、Rust stable MSVC、Visual Studio C++ Build Tools、PowerShell 7。NSIS 3.13 位于 desktop/target/tools/nsis-3.13。第一次构建前准备两个工程的 Cargo 依赖和 desktop/target/codec 中的精简版 FFmpeg、dav1d 授权文件。已有本地缓存时可以全程离线构建。

```powershell
cargo fetch --locked --manifest-path desktop/Cargo.toml
cargo fetch --locked --manifest-path desktop/core/Cargo.toml
./desktop/package-native.ps1 -Version 0.6.0
```

首次准备媒体工具可用旧的开发辅助脚本 desktop/prepare_media.py。运行该脚本需要项目虚拟环境、Git Bash 及支持 zstd 的 tar。打包脚本直接复制编译好的 FFmpeg 和许可证，最终安装包仅包含明确列出的文件。安装新版本前先退出旧客户端。旧版本安装目录中已有的 Python 文件不会被自动删除。要检查干净的安装内容，请选空的程序目录。

## 验收

```powershell
cargo test --manifest-path desktop/Cargo.toml --release --locked --offline
cargo test --manifest-path desktop/core/Cargo.toml --release --locked --offline
node desktop/test_restore.js
.venv\Scripts\python.exe desktop/test_native_install.py
.venv\Scripts\python.exe -m unittest desktop.test_native_demo
.venv\Scripts\python.exe desktop/test_native_browser.py
```

安装测试使用临时目录与测试数据，去除注册表和快捷方式操作，先后运行两次安装再卸载。只给被测进程提供 Windows 系统目录，在示例与模拟账号两条路径上检查启动、账号隔离和数据保留。该测试关闭实时连接、自动同步及媒体下载，未执行真实账号写入。

## 发布前需要验证

分别检查扫码恢复、实时推送和断线补抓、跨设备撤回和表态、图片与视频上传、官方收藏同步，以及配置 AI 服务后的流式输出。官方收藏刷新会提交一次已有表情，删除会更新远端列表。使用专用测试账号并在手机上核对结果。分享发布前还需检查依赖许可、签名和干净 Windows 环境中的兼容性。
