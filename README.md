<div align="center">

# WeiboChatDesk

在电脑上收发微博群消息，把聊天记录保存在本地，随时查找原来的对话。

**[下载 Windows 桌面版](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.5/WeiboChatDesk-0.6.5-Native-Offline-x64.exe)**　 · 　**[下载 Python 网页版](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.5/WeiboChatDesk-share-0.6.5-Python.zip)**

<sub>v0.6.5　·　桌面版支持 Windows x64，网页版支持 Windows 和 macOS</sub>

</div>

![WeiboChatDesk 群聊界面，使用虚构的演示消息](docs/screenshot.png)

## 聊天与回看

- **收发消息**　实时聊天，引用回复，分享图片、视频和文件。
- **查找对话**　按关键词、成员或日期搜索，点开结果查看前后消息。
- **对照阅读**　将两个群并排放在同一条时间线上，按发送顺序回看讨论。
- **减少打扰**　为不同群单独设置提醒，折叠重复消息，调整字号和背景。

<details>
<summary>查看搜索和双群时间线截图</summary>

![搜索结果与消息上下文](docs/screenshot-search.png)

![两个群共用一条时间轴](docs/screenshot-merge.png)

</details>

## 开始使用

**Windows 桌面版**　运行安装包，用手机微博扫码登录。也可以先点「体验示例群聊」，无需账号。桌面版使用 Rust，运行需要 WebView2。[桌面版指南](https://github.com/jerrywang95/WeiboChatDesk/blob/main/desktop/README.md)

**Python 网页版**　安装 Python 3.10 或更高版本，解压后运行 Windows 的 `setup.bat` 或 macOS 的 `setup.command`。[网页版指南](docs/WEB.md)

**从旧版升级**　桌面版从托盘退出后覆盖安装。网页版请按[升级说明](docs/0.6.5.md#安装与升级)操作。桌面版和网页版使用独立的数据目录。

---

[文档目录](docs/README.md) · [功能详解](docs/FEATURES.md) · [更新日志](docs/CHANGELOG.md) · [历史版本与校验文件](https://github.com/jerrywang95/WeiboChatDesk/releases) · [MIT 许可](LICENSE)

<sub>非微博官方工具。请仅归档自己已加入的群聊，妥善保管登录信息和备份。使用可选的 AI 功能时，相关消息和上下文会发送给你配置的服务。<a href="docs/WEB.md#免责声明">使用须知</a></sub>
