# WeiboChatDesk Desktop 0.6.0 预览版

Windows x64 版本使用 Tauri 2、WebView2 和独立 Python 服务。保留原版网页客户端，运行桌面版不需要启动 start.bat，也不需要安装系统 Python。

## 使用

- 安装版运行 `out/WeiboChatDesk-0.6.0-Preview-x64.exe`。便携版运行 `out/WeiboChatDesk/WeiboChatDesk.exe`，请保留同目录的运行文件。系统需有 Microsoft Edge WebView2 Runtime。
- 选择「微博扫码登录」，在微博官方登录窗口用手机微博的扫一扫确认。登录验证完成后选择要关注的群。上次已选的群会自动勾选，群号支持搜索。已有登录状态可能直接进入选群。
- 关闭聊天窗口会隐藏至托盘。左键托盘图标恢复窗口，右键可返回登录页或退出。切换账号前请先保存未发送的草稿，回到登录页后点击「清除微博登录状态」，再重新扫码。
- 「体验示例群聊」只载入演示数据。也可单独打开 `WeiboChatDesk-Demo.exe`，此入口只支持离线演示，关窗即退出。
- 桌面版使用 `%LOCALAPPDATA%\app.weibochatdesk.desktop`。账号数据保存在各自的 `account-编号` 子目录中，网页版本的库和配置不会自动导入。卸载保留本地聊天数据。
- 微博官方页面使用桌面版专属 WebView2 登录目录。服务仅从父进程的标准输入接收本次会话，登录凭证不写入桌面版配置文件、消息数据库或命令行。未启用云端同步。
- 预览版没有代码签名或桌面自动升级。请勿使用旧网页版本的 upgrade.bat 覆盖桌面安装目录。

## 构建与测试

在仓库根目录使用 Windows x64、Python 3.14 虚拟环境（按 requirements.txt 安装）、Rust stable MSVC、Visual Studio C++ Build Tools 和 NSIS 3.13。将 makensis.exe 加入 PATH 或将 NSIS 解压到 desktop/target/tools/nsis-3.13。构建前从托盘退出旧的便携版。

```powershell
.venv\Scripts\python.exe desktop/package.py
.venv\Scripts\python.exe -m unittest desktop.test_desktop
```

开发调试可运行 `cargo run --manifest-path desktop/Cargo.toml --locked`。打包脚本使用独立目录，只复制必要的源码、前端资源、Python 标准库和项目依赖，自动排除开发数据库与用户配置。公开分发前需要复核依赖及媒体组件的再分发许可、签名和干净环境的安装测试。
