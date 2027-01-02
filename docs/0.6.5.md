# WeiboChatDesk 0.6.5 正式版

**Rust 桌面版** 和 **Python 网页版** 均可单独使用。已有用户请按原来使用的版本类型升级。两个版本共享聊天界面，使用独立的配置和数据目录。

## 下载哪个文件？

| 版本 | 下载与要求 |
| --- | --- |
| Windows x64 桌面版 | [下载离线安装包](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.5/WeiboChatDesk-0.6.5-Native-Offline-x64.exe) · 支持扫码登录，无需安装 Python。运行需要 Microsoft Edge WebView2 Runtime。 |
| Windows / macOS 网页版 | [下载 Python 分享包](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.5/WeiboChatDesk-share-0.6.5-Python.zip) · 需要 Python 3.10 或更高版本，首次配置需要联网安装依赖。 |

[校验文件 SHA256SUMS.txt](https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.6.5/SHA256SUMS.txt) 覆盖上述两个文件。GitHub 自动生成的 Source code 压缩包不含桌面安装程序或网页版升级清单。

## 主要变化

- 合并时间线分别显示各群的加载状态，补录历史消息后自动刷新，并保留阅读位置。
- 微博卡片支持查看实况照片，改善部分视频的识别和播放。
- 图片查看器在高分屏上按实际像素显示 100% 缩放，改善长图浏览。
- 提高群主和嘉宾消息中链接卡片的文字对比度。
- 修复桌面版更新信息显示异常和旧示例库打开失败的问题，改善文件被短暂占用时的保存体验。

## 安装与升级

**桌面版**

- 首次安装时，分别选择程序目录和聊天数据目录。安装可离线完成，登录与同步需要网络。安装程序未签名，建议下载后核对 SHA256。
- 从旧版升级时，先从系统托盘退出程序，再覆盖安装到原程序目录即可。

[桌面版使用说明](https://github.com/jerrywang95/WeiboChatDesk/blob/main/desktop/README.md)

**网页版**

- 将 ZIP 解压到新目录。首次使用运行 `setup.bat`（Windows）或 `setup.command`（macOS）。
- 从旧版升级时，先停止旧服务并备份数据，在新解压的目录中运行 `upgrade.bat` 或 `upgrade.command`，选择旧版网页程序目录。请勿将升级脚本用于桌面安装目录。

[网页版使用说明](https://github.com/jerrywang95/WeiboChatDesk/blob/main/docs/WEB.md)

## 注意事项

- 不要直接删除整个 `cache` 文件夹，部分历史媒体可能只有本地缓存副本。
- 真正的扫码登录、在线消息同步及官方接口可用性取决于网络与账号；请以实际使用为准。
