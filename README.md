# WeiboChatDesk

把你已加入的微博群聊保存在电脑上。平时可以收发消息，想找回一段对话时，可以按关键词、成员或日期搜索，直接跳回当时的上下文。

## 下载 0.6.0

| 版本 | 适合谁 | 下载 |
| --- | --- | --- |
| **Rust 桌面版** | Windows x64 用户，扫码登录，无需安装 Python | [离线安装包 · EXE](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.0/WeiboChatDesk-0.6.0-Native-Offline-x64.exe) |
| **Python 网页版** | Windows 或 macOS 用户，在浏览器里使用，可沿用原有配置 | [网页版 · ZIP](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.0/WeiboChatDesk-share-0.6.0-Python.zip) |

第一次用可以先体验示例群聊，无需微博账号。已有用户请先备份数据，再按[升级指南](docs/0.6.0.md)操作。两版的数据目录相互独立。

![示例群聊中的消息、图片和成员列表](docs/screenshot.png)

## 主要功能

### 日常聊天

接收实时消息，发送文字、图片、视频和文件。可以引用回复、@ 成员、给消息表态，也可以把常用图片和表情存到本机。

### 查找记录

按关键词、成员和时间范围筛选消息。点开搜索结果就能查看前后对话，图片、视频和文件也可以直接预览。

### 同时关注多个群

把两个群并排放在同一条时间线上，按发送时间对照阅读。每个群可以单独设置提醒、过滤规则和阅读位置。

### 个性化与辅助阅读

调整字号、主题和聊天背景，折叠不想看的消息。配置自己的 AI 服务后，还可以解读选中的对话或整理成员档案。

<details>
<summary>查看更多界面截图 · 搜索与合并时间线</summary>

![按关键词和成员查找聊天记录](docs/screenshot-search.png)

![两个群共用一条时间轴](docs/screenshot-merge.png)

</details>

## 使用指南

- **桌面版** · [安装、扫码登录与账号管理](https://github.com/jerrywang95/WeiboChatDesk/blob/v0.6.0/desktop/README.md)。运行需要 Microsoft Edge WebView2。
- **网页版** · [首次配置](docs/WEB.md#快速开始) · [升级旧版](docs/WEB.md#更新与升级) · [常见问题](docs/WEB.md#常见问题)。运行需要 Python 3.10 或更高版本。
- **更多资料** · [功能详解](docs/FEATURES.md) · [更新日志](docs/CHANGELOG.md) · [发布文件与校验值](https://github.com/jerrywang95/WeiboChatDesk/releases/tag/v0.6.0)

## 隐私与使用范围

这是非官方工具，截图使用演示数据。请仅归档自己已加入的群聊，遵守[微博用户协议](https://weibo.com/signup/v5/protocol)，尊重群成员隐私，并妥善保管 Cookie 和备份。

聊天记录保存在本机。使用可选的 AI 功能时，相关消息和上下文会发送到你配置的服务。详见[使用说明与免责声明](docs/WEB.md#免责声明)。

[MIT License](LICENSE) © 2026 jerrywang95
