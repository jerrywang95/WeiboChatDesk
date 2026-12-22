# WeiboChatDesk 0.6.0-rc-native54 · Windows x64

这是首个使用 Rust 本地服务的公开桌面版。相比 preview.1，桌面安装包已移除 Python 运行环境。支持微博扫码登录、恢复上次账号、多账号切换、合并时间线、本地搜索和媒体预览。

## 下载和使用

1. 在本页 Assets 中下载 `WeiboChatDesk-0.6.0-rc-native54-Native-Offline-x64.exe`（约 11.8 MiB）。源码压缩包不含安装程序。安装包未签名，可用 PowerShell 的 `Get-FileHash` 对照同名 `.sha256` 文件。
2. 安装程序可离线运行，客户端需要 Microsoft Edge WebView2 Runtime。没有该组件的电脑请在离线前备好运行环境。登录和同步需要网络。
3. 选择独立的程序目录和聊天数据目录。启动后可先点「体验示例群聊」，或用手机微博扫码登录并选择群聊。

## 从旧版升级

- **Python 网页版用户**可以保留 [v0.5.3 稳定版](https://github.com/jerrywang95/WeiboChatDesk/releases/tag/v0.5.3)。两版可以装在同一台电脑上，请分开使用程序和数据目录。桌面版不会自动导入网页版的数据库或配置。请勿用网页版的 upgrade.bat 更新桌面版。
- **preview.1 桌面用户**请从托盘退出旧版，关闭演示窗口，备份聊天数据后再安装。两个桌面版本共用默认安装位置、快捷方式和卸载入口，请按覆盖升级处理。建议保留原数据路径，默认为 `%LOCALAPPDATA%\app.weibochatdesk.desktop`。覆盖安装可能留下旧版文件。

## 已知问题

- 个别 WebView2 组件可能导致迁移、清除登录状态或卸载时清理数据中止。遇到归属冲突请保留原目录，不要手动删除登录文件。
- 多链接消息的卡片偶尔顺序不一致。正文中仅锚点不同的链接可能跳到同一位置，B 站卡片可能丢失分集和进度。
- 本版为预发布，尚未完成真实账号全流程和全新 Windows 环境验证。重要数据请先备份。

[桌面版使用与构建说明](https://github.com/jerrywang95/WeiboChatDesk/blob/v0.6.0-rc-native54/desktop/README.md)
