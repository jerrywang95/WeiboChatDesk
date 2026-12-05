# -*- coding: utf-8 -*-
"""微博「已加入的群」查询协议（共享实现）。

首次配置向导（scripts/first_setup.py）和运行中的网页设置面板都走这里，
避免同一套 Cookie / 请求边界 / 错误分类实现两份：

  * 凭证只发给 api.weibo.com；不自动跟随重定向；
  * TLS 证书校验由调用方显式传入（向导固定开启，服务端跟随 tls_verify）；
  * 只返回群对象，不打印、不缓存 Cookie。

错误统一抛 GroupApiError（仍是 RuntimeError 的子类，兼容旧调用方）。
"""
from __future__ import annotations

import time
from urllib.parse import urlparse

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
API = "https://api.weibo.com"
API_HOST = "api.weibo.com"


class GroupApiError(RuntimeError):
    """已分类的接口错误；code 供前端给出可操作的提示。

    cookie_expired = Cookie 失效 / 未登录（error 21301）
    network        = 连接失败、超时、代理拦截
    upstream       = 微博返回非 200 / 非 JSON / 重定向 / 其它业务错误
    """

    def __init__(self, code: str, message: str, status: int = 502):
        super().__init__(message)
        self.code = code
        self.status = int(status)


def _session():
    import requests
    s = requests.Session()
    # 不在 Session 上放 Cookie：每次请求显式只发给 api.weibo.com；
    # 也不允许重定向，避免凭证被带到其他站点。
    s.headers.update({"User-Agent": UA, "Referer": "https://api.weibo.com/chat"})
    return s


def _api_get_json(sess, path: str, cookie: str, params: dict | None = None,
                  verify: bool = True) -> dict:
    url = API + path
    if urlparse(url).hostname != API_HOST:
        raise GroupApiError("upstream", "内部错误：拒绝向非微博接口发送凭证")
    try:
        r = sess.get(url, params=params or {},
                     headers={"Cookie": cookie},
                     timeout=20, allow_redirects=False, verify=bool(verify))
    except Exception as e:
        raise GroupApiError("network",
                            f"网络请求失败（{type(e).__name__}），请检查网络/代理后重试")
    if 300 <= r.status_code < 400:
        raise GroupApiError("upstream", "接口返回了重定向，已中止（不会把 Cookie 转发到其他站点）")
    if r.status_code != 200:
        raise GroupApiError("upstream", f"微博接口返回 HTTP {r.status_code}，请稍后重试")
    try:
        data = r.json()
    except Exception:
        raise GroupApiError("upstream",
                            "微博接口返回的不是有效 JSON（可能被网络代理拦截），请稍后重试")
    if not isinstance(data, dict):
        raise GroupApiError("upstream", "微博接口返回格式异常，请稍后重试")
    return data


def validate_cookie(cookie: str, verify: bool = True) -> tuple[str, str]:
    """返回 (uid, 昵称)；失败抛 GroupApiError（不含完整响应报文）。"""
    sess = _session()
    d = _api_get_json(sess, "/webim/query_primary_info.json", cookie,
                      {"source": "209678993", "t": int(time.time() * 1000)},
                      verify=verify)
    code = d.get("error_code")
    if code == 21301:
        raise GroupApiError("cookie_expired",
                            "Cookie 已失效（未登录，error 21301），请重新复制", 401)
    if code:
        raise GroupApiError("upstream",
                            f"微博接口返回错误（error_code={code}），请重新复制 Cookie")
    prof = d.get("profile") or {}
    uid = str(prof.get("id") or "") if isinstance(prof, dict) else ""
    if not uid:
        raise GroupApiError("cookie_expired",
                            "接口没有返回账号信息：Cookie 可能不完整或已失效", 401)
    return uid, str(prof.get("screen_name") or "")


def fetch_joined_groups(cookie: str, verify: bool = True) -> list[dict]:
    """拉取「已加入的群」，按群号去重。失败抛 GroupApiError。

    返回的是接口原始群对象（含 name/member_count 等）；调用方只能按白名单
    取字段，绝不能把整个对象直接返回给浏览器。
    """
    sess = _session()
    d = _api_get_json(sess, "/webim/groupchat/query_join_groups.json", cookie,
                      {"source": "209678993"}, verify=verify)
    code = d.get("error_code")
    if code == 21301:
        raise GroupApiError("cookie_expired",
                            "Cookie 已失效（未登录，error 21301），请重新复制", 401)
    if code:
        raise GroupApiError("upstream",
                            f"拉取群列表失败（error_code={code}），请稍后重试")
    raw = d.get("join_groups")
    if raw is None:
        raise GroupApiError("cookie_expired",
                            "接口没有返回群列表：Cookie 可能已失效，请重试", 401)
    if not isinstance(raw, list):
        raise GroupApiError("upstream", "群列表返回格式异常，请稍后重试")
    out, seen = [], set()
    for g in raw:
        if not isinstance(g, dict):
            continue
        try:
            gid = int(g.get("id") or 0)
        except (TypeError, ValueError):
            continue
        if not gid or gid in seen:
            continue
        seen.add(gid)
        out.append(g)
    return out
