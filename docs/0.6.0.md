# WeiboChatDesk 0.6.0 正式版

本次同时发布 **Rust 桌面版** 和 **Python 网页版**。已有用户请按原来使用的版本类型升级。两个版本共享聊天界面，使用独立的配置和数据目录。

## 下载哪个文件？

| 版本 | 下载与要求 |
| --- | --- |
| Windows x64 桌面版 | [下载离线安装包](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.0/WeiboChatDesk-0.6.0-Native-Offline-x64.exe) · 支持扫码登录，无需安装 Python。运行需要 Microsoft Edge WebView2 Runtime。 |
| Windows / macOS 网页版 | [下载 Python 分享包](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.0/WeiboChatDesk-share-0.6.0-Python.zip) · 需要 Python 3.10 或更高版本，首次配置需要联网安装依赖。 |

[校验文件 SHA256SUMS.txt](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.0/SHA256SUMS.txt) 覆盖上述两个文件。GitHub 自动生成的 Source code 压缩包不含桌面安装程序或网页版升级清单。

## 主要变化

- 桌面版首次正式发布 Rust 本地服务，支持扫码登录、恢复上次账号、多账号切换、离线示例群聊和独立的数据目录。
- 两版都更新了链接卡片、合并时间线、消息呈现设置和人物档案功能。[查看更新日志](https://github.com/jerrywang95/WeiboChatDesk/blob/main/docs/CHANGELOG.md)

## 安装与升级

**桌面版**

- 首次安装时，分别选择程序目录和聊天数据目录。安装可离线完成，登录与同步需要网络。安装程序未签名，建议下载后核对 SHA256。
- 从旧版升级时，请先从托盘退出程序，关闭演示窗口并备份数据。下载正式版安装包，覆盖安装到原程序目录，并保留原数据路径。默认数据目录为 `%LOCALAPPDATA%\app.weibochatdesk.desktop`。

[桌面版使用说明](https://github.com/jerrywang95/WeiboChatDesk/blob/main/desktop/README.md)

**网页版**

- 将 ZIP 解压到新目录。首次使用运行 `setup.bat`（Windows）或 `setup.command`（macOS）。
- 从旧版升级时，先停止旧服务并备份数据，在新解压的目录中运行 `upgrade.bat` 或 `upgrade.command`，选择旧版网页程序目录。请勿将升级脚本用于桌面安装目录。

[网页版使用说明](https://github.com/jerrywang95/WeiboChatDesk/blob/v0.6.0/docs/WEB.md)

## 已知问题

- 桌面版遇到无法确认归属的 WebView2 组件时，迁移、清除登录状态或卸载清理可能中止。请保留原目录，避免手动删除登录文件。
- 多链接消息中的卡片偶尔顺序不一致。正文中仅锚点不同的链接可能跳到同一位置，B 站卡片可能丢失分集和播放进度。
