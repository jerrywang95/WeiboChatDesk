# -*- coding: utf-8 -*-
"""分享链接的 HTTPS 归一化。

只处理“明确的 http:// + 已确认支持 TLS 的微博官方主机”这一种情况：
- 主机名精确匹配（大小写不敏感），不做后缀/包含匹配，仿冒域一律不动；
- 只替换 scheme，path / query / fragment / 百分号编码原样保留；
- 带账号信息、显式端口、空白或反斜杠的 URL 不猜，保持原样；
- 第三方链接、已 https 的链接、非 http scheme 全部原样返回。

媒体下载地址、API 路由和自定义服务地址不走这里。
"""
from __future__ import annotations

import re
from urllib.parse import urlsplit

# 实测均有 HTTPS 响应（含根路径 404 但 TLS 可用的主机）。t.cn 的后续跳转
# 由短链服务决定，这里只保证短链本身的点击入口是 HTTPS。
SHARE_HTTPS_HOSTS = frozenset({
    "weibo.com",
    "www.weibo.com",
    "weibo.cn",
    "m.weibo.cn",
    "video.weibo.com",
    "h5.video.weibo.com",
    "t.cn",
})

_WS_OR_BACKSLASH = re.compile(r"[\s\\\x00-\x1f\x7f]")


def share_https_url(url: str) -> str:
    """把官方微博分享链接的 http:// 升级为 https://；其余 URL 原样返回。"""
    if not isinstance(url, str) or not url[:7].lower() == "http://":
        return url
    # urlsplit 会容忍/剥离部分控制字符；先整体拒绝，避免解析结果和实际点击目标不一致。
    if _WS_OR_BACKSLASH.search(url):
        return url
    try:
        p = urlsplit(url)
        host = (p.hostname or "").lower()
        port = p.port
    except ValueError:
        return url
    if p.scheme.lower() != "http" or not host:
        return url
    if p.username is not None or p.password is not None:
        return url
    # 显式端口一律不动：http://host:80 改成 https 后端口就错了；
    # 空端口（host:）也按可疑 URL 处理。
    if port is not None or ":" in p.netloc.rsplit("@", 1)[-1]:
        return url
    if host not in SHARE_HTTPS_HOSTS:
        return url
    return "https://" + url[7:]
