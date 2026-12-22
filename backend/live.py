# -*- coding: utf-8 -*-
"""微博 WebIM CometD WebSocket 实时客户端。

协议（公开黑盒观测整理；示例中的 uid/gid/mid 均为虚构占位）：
  1. 连接 wss://web.im.weibo.com/im（一次性 WebSocket，CometD 3.6.2 服务器）
  2. /meta/handshake → 获得 clientId
  3. POST api.weibo.com/webim/report.json（type1 会话初始化 + type3 绑定
     clientId 到当前账号）——**缺少此步订阅会被 403 create_denied 拒绝**
  4. /meta/subscribe 订阅 /im/<自己uid>：所有群聊与私信推送都从这里来
     （订阅 /im/<群gid> 会被权限拒绝，不需要）
  5. /meta/connect 长连接；服务器在 advice.timeout(170s) 超时后回包，需续发
  6. 群消息推送：{"channel": "/im/<uid>",
                  "data": {"sub_type":321, "type":"groupchat", "info":{...含 gid/mid/content/fids}}}

本模块为后台线程：断线自动重连（指数退避），重连成功后由上层触发补齐。
"""
from __future__ import annotations

import json
import hashlib
import logging
import random
import ssl
import string
import threading
import time
from urllib.parse import quote as urlquote
from urllib.request import getproxies

import requests
import urllib3
import websocket

from . import settings, tlschain

urllib3.disable_warnings()
log = logging.getLogger("weibochatdesk.live")

_native = None


def _verified_socket(options):
    # Keep the configured proxy route and certificate chain recovery on the
    # compatibility transport until both are supported by the native client.
    if _native and not any(protocol in getproxies() for protocol in ("https", "wss", "all")):
        try:
            return _native.LiveSocket(options["header"]["Cookie"])
        except ConnectionError:
            log.info("系统 TLS 握手未完成，尝试现有证书链校验")
    return tlschain.connect_websocket(settings.DATA_DIR / "certs", **options)
WS_URL = "wss://web.im.weibo.com/im"
API = "https://api.weibo.com"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")


class _Reconnect(Exception):
    pass


class CookieExpiredError(Exception):
    pass


def _rid(n: int = 12) -> str:
    return "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(n))


# ── 表态更新推送（只认仓库既有的 attitude_update schema）────────
#
# 证据只有仓库里已有的字段：sub_type=9999、info.type="attitude_update"、
# info.data.{mid,attitudes,users}（见 weibo_im/parser.py:extract_attitude_data）。
# 没有观察到官方的新帧，因此这里不猜任何新协议：
#   * 只有上述标记齐全才当作表态事件；
#   * 缺少 attitudes / 类型不对 / ID 冲突 / 条目畸形 → 整条拒绝，绝不按“空列表”清空；
#   * 空列表是唯一明确的“清除”语义；
#   * mid 全程按字符串处理（JSON 大整数在 Python 里精确，转 float 会丢精度）。
_BAD_ID = object()


def _id_text(v) -> str | object | None:
    """ID → 十进制字符串；None/空串=未提供，_BAD_ID=存在但畸形。"""
    if v is None:
        return None
    if isinstance(v, bool):
        return _BAD_ID
    if isinstance(v, int):
        return str(v) if v > 0 else _BAD_ID
    if isinstance(v, str):
        s = v.strip()
        if not s:
            return None
        if s.isascii() and s.isdigit() and s.strip("0"):
            return s
    return _BAD_ID


def _gid_int(v) -> int | None:
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, int):
        return v if v > 0 else None
    if isinstance(v, str):
        s = v.strip()
        if s and s.isascii() and s.isdigit():
            try:
                n = int(s)
            except ValueError:
                return None
            return n if n > 0 else None
    return None


def _is_attitude_subtype(v) -> bool:
    return (isinstance(v, int) and not isinstance(v, bool) and v == 9999) or v == "9999"


def _normalize_attitudes(alist) -> list[dict] | None:
    """表态列表 → [{'name','count'}]；任何一条畸形都返回 None（整条事件拒绝）。"""
    if not isinstance(alist, list):
        return None
    out: list[dict] = []
    for it in alist:
        if isinstance(it, str):
            name = it.strip()
            if not name:
                return None
            out.append({"name": name, "count": 0})
            continue
        if not isinstance(it, dict):
            return None
        name = it.get("name")
        if not isinstance(name, str) or not name.strip():
            return None
        c = it.get("count", 0)
        if c is None:
            c = 0
        if isinstance(c, bool):
            return None
        if isinstance(c, str):
            cs = c.strip()
            if not (cs and cs.isascii() and cs.isdigit()):
                return None
            try:
                c = int(cs)
            except ValueError:
                return None
        if not isinstance(c, int) or c < 0:
            return None
        row = {"name": name.strip(), "count": int(c)}
        sel = it.get("selected")
        if sel in (0, 1, True, False, "0", "1", "true", "false", "True", "False"):
            row["selected"] = 1 if str(sel).lower() in ("1", "true") else 0
        out.append(row)
    return out


def parse_attitude_push(data: dict) -> dict | None:
    """校验并提取一条既有 schema 的表态更新；不满足则返回 None。

    返回 {'gid': int, 'mid': str, 'attitudes': list, 'users': dict}。
    注意：这里接受 nested data.mid，也兼容外层 info.mid / info.id；多处同时存在
    给出同一个 ID 才通过，互相冲突则拒绝。
    """
    if _native is not None:
        parsed = _native.parse_attitude(json.dumps(data, ensure_ascii=False))
        return json.loads(parsed) if parsed else None
    if not isinstance(data, dict):
        return None
    if data.get("type") != "groupchat":
        return None
    if not _is_attitude_subtype(data.get("sub_type")):
        return None
    info = data.get("info")
    if not isinstance(info, dict):
        return None
    # 仓库既有事件用 info.type 显式标识；未知/缺失标记一律不当表态处理
    if info.get("type") != "attitude_update":
        return None
    d = info.get("data")
    if d is None:
        d = {}
    if not isinstance(d, dict):
        return None
    # 旧处理器也支持 info.attitudes；只在内层未提供键时回退。
    # 明确的内层 [] 或畸形数据不能被外层旧值掩盖。
    if "attitudes" in d:
        src = d
    elif "attitudes" in info:
        src = info
    else:
        return None

    gid = _gid_int(info.get("gid"))
    if gid is None:
        return None
    if "gid" in d and d.get("gid") is not None and d.get("gid") != "":
        gid2 = _gid_int(d.get("gid"))
        if gid2 is None or gid2 != gid:
            return None

    mids: list[str] = []
    for v in (d.get("mid"), info.get("mid"), info.get("id")):
        t = _id_text(v)
        if t is _BAD_ID:
            return None
        if t is not None:
            mids.append(t)          # type: ignore[arg-type]
    if not mids or any(m != mids[0] for m in mids[1:]):
        return None

    attitudes = _normalize_attitudes(src.get("attitudes"))
    if attitudes is None:
        return None
    users = src.get("users", {})
    if users is None:
        users = {}
    if not isinstance(users, dict):
        return None
    return {"gid": gid, "mid": mids[0], "attitudes": attitudes, "users": users}


class LiveClient(threading.Thread):
    def __init__(self, cfg: dict, pipeline, on_events=None):
        super().__init__(daemon=True, name="weibo-cometd")
        self.cfg = cfg
        self.pipeline = pipeline
        self.on_events = on_events or (lambda events: None)
        self.stop_flag = threading.Event()
        self._msg_id = 0
        self._lock = threading.Lock()
        self._status = {
            "state": "starting", "connected": False, "subscribed": False,
            "own_uid": "", "own_name": "", "client_id": "", "cred": "",
            "connected_at": 0, "last_push_at": 0, "last_error": "",
            "pushed": 0, "cookie_warn": "",
        }

    # ── 状态 ──────────────────────────────────────────────

    def snapshot(self) -> dict:
        with self._lock:
            st = dict(self._status)
        st["thread_alive"] = self.is_alive()
        return st

    def _set(self, emit: bool = True, **kw):
        with self._lock:
            self._status.update(kw)
            st = dict(self._status)
        if emit:
            self.on_events([{"type": "live_status", "status": st,
                             "just_connected": kw.get("_just_connected", False)}])

    # ── 主循环 ────────────────────────────────────────────

    def run(self):
        backoff = 5
        while not self.stop_flag.is_set():
            ws = None
            try:
                ws = self._connect_once()
                backoff = 5
                backoff = self._frame_loop(ws)
            except CookieExpiredError as e:
                self._note_gap("cookie-expired")
                self._set(state="cookie_expired", connected=False, subscribed=False,
                          last_error=f"Cookie 已过期：{e}", cookie_warn="cookie_expired")
                backoff = 300
            except _Reconnect as e:
                self._note_gap("ws-disconnect")
                self._set(state="reconnecting", connected=False, subscribed=False,
                          last_error=str(e))
            except Exception as e:
                detail = f"{type(e).__name__}: {e}"
                if "CERTIFICATE_VERIFY_FAILED" in str(e):
                    detail = ("实时连接证书校验失败：请检查系统时间和本机证书环境；"
                              "服务端缺少中间证书也可能导致此错误。"
                              "自动补链未能解决此错误，详见 README 的常见问题。"
                              f"原始错误：{detail}")
                log.warning("live loop error: %s", detail)
                self._note_gap("ws-error")
                self._set(state="error", connected=False, subscribed=False,
                          last_error=detail)
            finally:
                if ws is not None:
                    try:
                        ws.close()
                    except Exception:
                        pass
            # 可中断等待
            for _ in range(int(backoff)):
                if self.stop_flag.is_set():
                    return
                time.sleep(1)
            backoff = min(backoff * 2, 120)

    def _note_gap(self, why: str):
        """实时通道断了：立刻冻结补抓边界（「断线前归档到哪」）。

        必须在这一刻冻结，而不是等到重连之后：重连后第一条推送会先入库，
        那时再读「库内最新 mid」就已经把缺口盖住了。
        """
        try:
            for gid in (self.cfg.get("watched_gids") or []):
                self.pipeline.freeze_boundary(int(gid), why=why, pending=True)
        except Exception as e:
            log.debug("freeze boundary on gap: %s", e)

    # ── 单次连接 ──────────────────────────────────────────

    def _make_session(self, cookie: str) -> requests.Session:
        s = requests.Session()
        # 请求带整套登录 Cookie：必须校验证书
        s.verify = settings.tls_verify()
        s.headers.update({
            "User-Agent": UA,
            "Origin": "https://api.weibo.com",
            "Referer": "https://api.weibo.com/chat",
            "Cookie": cookie,
        })
        return s

    def _own_uid(self, sess: requests.Session) -> tuple[str, str]:
        ts = int(time.time() * 1000)
        r = sess.get(f"{API}/webim/query_primary_info.json",
                     params={"source": "209678993", "t": ts}, timeout=20)
        d = r.json()
        if d.get("error_code") == 21301:
            raise CookieExpiredError("query_primary_info 21301")
        prof = d.get("profile") or {}
        uid = str(prof.get("id") or "")
        if not uid:
            raise _Reconnect(f"cannot resolve own uid: {str(d)[:200]}")
        return uid, prof.get("screen_name") or ""

    def _report(self, sess: requests.Session, payload: dict):
        body = "data=" + urlquote(json.dumps(payload, ensure_ascii=False)) + "&source=209678993"
        r = sess.post(f"{API}/webim/report.json", data=body,
                      headers={"Content-Type": "application/x-www-form-urlencoded",
                               "X-Requested-With": "XMLHttpRequest"},
                      timeout=20)
        try:
            d = r.json()
            if d.get("error_code") == 21301:
                raise CookieExpiredError("report 21301")
        except ValueError:
            pass

    def _next_id(self) -> str:
        self._msg_id += 1
        return str(self._msg_id)

    def _connect_once(self):
        cookie, src = settings.read_cookie()
        if not cookie:
            raise _Reconnect("未找到微博 cookie：请重新运行 setup.bat（Windows）或 setup.command（macOS）更新 Cookie；"
                             "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
        sess = self._make_session(cookie)
        self._set(emit=False, state="connecting", connected=False,
                  subscribed=False, cookie_warn="")
        own_uid, own_name = self._own_uid(sess)

        # WebSocket 也带着 Cookie：默认校验证书（sslopt 里绝不能常开 CERT_NONE）
        sslopt = ({"cert_reqs": ssl.CERT_REQUIRED, "check_hostname": True}
                  if settings.tls_verify() else {"cert_reqs": ssl.CERT_NONE})
        connect_options = dict(
            header={"Cookie": cookie, "Origin": "https://api.weibo.com", "User-Agent": UA},
            sslopt=sslopt,
            timeout=60, enable_multithread=True)
        if settings.tls_verify():
            ws = _verified_socket(connect_options)
        else:
            ws = websocket.create_connection(WS_URL, **connect_options)
        log.info("cometd ws connected, own_uid=%s (%s)", own_uid, own_name)

        self._comet = _native.CometSession(own_uid) if _native else None
        if self._comet:
            try:
                ws.send(self._comet.handshake())
                binding = self._comet.bind(json.dumps(self._recv_single(ws)), _rid(15))
                if not binding:
                    raise _Reconnect("handshake failed")
                plan = json.loads(binding)
                client_id = plan["client"]
                for report in plan["reports"]:
                    self._report(sess, report)
                ws.send(json.dumps(plan["subscribe"]))
            except Exception:
                ws.close()
                raise
        else:
            # handshake
            ws.send(json.dumps([{
                "id": self._next_id(), "version": "1.0", "minimumVersion": "1.0",
                "channel": "/meta/handshake",
                "supportedConnectionTypes": ["websocket", "long-polling", "callback-polling"],
                "advice": {"timeout": 60000, "interval": 0}}]))
            rep = self._recv_single(ws)
            if not rep or not rep.get("successful"):
                raise _Reconnect(f"handshake failed: {str(rep)[:200]}")
            client_id = rep.get("clientId")
            if not client_id:
                raise _Reconnect("handshake: no clientId")

            # report 绑定 clientId ↔ 账号
            sid = _rid(15)
            self._report(sess, {"sid": sid, "type": 1, "browser": "chrome",
                                "browser_ver": "131.0.0.0", "screen": "1920x1080",
                                "os": "Win10", "source_from": ""})
            self._report(sess, {"sid": sid, "type": 3, "client_id": client_id, "client_id_old": ""})

            # 订阅自己的频道
            ws.send(json.dumps([{"id": self._next_id(), "channel": "/meta/subscribe",
                                 "clientId": client_id, "subscription": f"/im/{own_uid}"}]))

        self._set(emit=False, own_uid=own_uid, own_name=own_name, client_id=client_id,
                  cred=hashlib.sha256(cookie.encode("utf-8")).hexdigest()[:16])
        # 记到配置里：搜索面板的「与我相关 / @我」需要知道自己的昵称，
        # 实时连接断开时也能用（否则只能等下次连上）。
        try:
            self.pipeline.wdb.set_config("own_uid", str(own_uid))
            self.pipeline.wdb.set_config("own_name", str(own_name))
        except Exception:
            pass

        if self._comet:
            try:
                ws.send(json.dumps(plan["connect"]))
            except Exception:
                ws.close()
                raise
            return ws
        # 建立 connect 长连接
        ws.send(json.dumps([{"id": self._next_id(), "channel": "/meta/connect",
                             "connectionType": "websocket", "advice": {"timeout": 0},
                             "clientId": client_id}]))
        return ws

    def _recv_single(self, ws) -> dict | None:
        """收一帧，取第一个 meta 消息（握手阶段用）。"""
        try:
            raw = ws.recv()
        except Exception as e:
            raise _Reconnect(f"recv during handshake: {e}")
        try:
            arr = json.loads(raw)
        except Exception:
            return None
        if isinstance(arr, dict):
            arr = [arr]
        return arr[0] if arr else None

    # ── 帧循环 ────────────────────────────────────────────

    def _frame_loop(self, ws) -> int:
        """持续收帧。正常路径上只会在需要重连时退出（抛 _Reconnect）。"""
        ws.settimeout(240)
        last_frame = time.time()
        connected_emitted = False
        while not self.stop_flag.is_set():
            try:
                raw = ws.recv()
            except (websocket.WebSocketTimeoutException, TimeoutError):
                if time.time() - last_frame > 260:
                    raise _Reconnect("no frames for 260s")
                continue
            except (websocket.WebSocketConnectionClosedException,
                    ConnectionResetError, OSError) as e:
                raise _Reconnect(f"ws closed: {e}")
            last_frame = time.time()
            if getattr(self, "_comet", None):
                if not raw:
                    raise _Reconnect("ws closed")
                for event in json.loads(self._comet.receive(raw.encode() if isinstance(raw, str) else raw)):
                    kind = event["type"]
                    if kind == "connected":
                        self._set(state="connected", connected=True,
                                  connected_at=int(time.time() * 1000),
                                  last_error="", _just_connected=True)
                    elif kind == "subscribed":
                        self._set(subscribed=True)
                    elif kind == "reconnect":
                        raise _Reconnect(event["reason"])
                    elif kind in ("write", "retry"):
                        if kind == "retry" and self.stop_flag.wait(.5):
                            return 0
                        ws.send(json.dumps(event["body"]))
                    elif kind == "push":
                        self._on_push(event["data"])
                continue
            try:
                arr = json.loads(raw)
            except Exception:
                continue
            if isinstance(arr, dict):
                arr = [arr]
            for m in arr:
                ch = m.get("channel") or ""
                if ch == "/meta/connect":
                    if m.get("successful"):
                        if not connected_emitted:
                            connected_emitted = True
                            self._set(state="connected", connected=True,
                                      connected_at=int(time.time() * 1000),
                                      last_error="", _just_connected=True)
                        # 立刻续发下一条 connect
                        ws.send(json.dumps([{
                            "id": self._next_id(), "channel": "/meta/connect",
                            "connectionType": "websocket",
                            "clientId": self._status["client_id"]}]))
                    else:
                        advice = (m.get("advice") or {}).get("reconnect")
                        err = m.get("error") or ""
                        if advice == "handshake" or "Unknown client" in str(err):
                            raise _Reconnect(f"connect rejected: {err}")
                        time.sleep(0.5)
                        try:
                            ws.send(json.dumps([{
                                "id": self._next_id(), "channel": "/meta/connect",
                                "connectionType": "websocket",
                                "clientId": self._status["client_id"]}]))
                        except Exception as e:
                            raise _Reconnect(f"re-connect send failed: {e}")
                elif ch == "/meta/subscribe":
                    if m.get("successful"):
                        self._set(subscribed=True)
                        log.info("subscribed %s", m.get("subscription"))
                    else:
                        raise _Reconnect(f"subscribe denied: {m.get('error')}")
                elif ch.startswith("/im/"):
                    self._on_push(m.get("data") or {})
                elif ch.startswith("/meta/"):
                    pass
        return 0

    # ── 推送处理 ──────────────────────────────────────────

    def _on_attitude_push(self, upd: dict):
        """一条已校验的表态更新：先写库（只更新已存在的消息），成功后再广播。

        不新建消息行；目标消息不在库里时直接放弃（安全最小方案，绝不伪造消息）。
        写库失败也不广播，避免界面显示一份刷新后就消失的状态。
        """
        gid = int(upd["gid"])
        mid = str(upd["mid"])
        attitudes = upd["attitudes"]
        apply = getattr(self.pipeline, "apply_attitude_update", None)
        if not callable(apply):
            log.warning("表态更新未入库：Pipeline 不支持 apply_attitude_update (gid=%s mid=%s)",
                        gid, mid)
            return
        try:
            res = apply(gid, mid, attitudes, users=upd.get("users") or {})
        except Exception as e:
            log.warning("表态更新写库异常 gid=%s mid=%s: %s", gid, mid, e)
            return
        if not isinstance(res, dict) or not res.get("ok"):
            log.info("表态更新未保存 gid=%s mid=%s：%s", gid, mid,
                     (res or {}).get("reason") if isinstance(res, dict) else "unknown")
            return
        log.info("attitude update gid=%s mid=%s (%d 项)", gid, mid, len(attitudes))
        self.on_events([{"type": "attitude", "gid": gid, "mid": mid,
                         "attitudes": attitudes}])

    def _on_push(self, data: dict):
        if not isinstance(data, dict):
            return
        if data.get("type") != "groupchat":
            return
        info = data.get("info")
        if not isinstance(info, dict):
            return
        try:
            gid = int(info.get("gid") or 0)
        except (TypeError, ValueError):
            return
        if self.cfg["watched_gids"] and gid not in self.cfg["watched_gids"]:
            return
        with self._lock:
            self._status["last_push_at"] = int(time.time() * 1000)
        # 表态更新推送（sub_type=9999）：不是消息，走专用校验/落库/广播路径。
        # 未知 9999 变体（如 info.type 缺失/不同）只记录并丢弃，绝不按“清空表态”处理。
        if _is_attitude_subtype(data.get("sub_type")):
            upd = parse_attitude_push(data)
            if upd is None:
                log.warning("忽略无法识别的 attitude_update 推送 gid=%s", gid)
                return
            self._on_attitude_push(upd)
            return
        try:
            new = self.pipeline.handle_raw([data], default_gid=gid)
        except Exception as e:
            log.warning("push handle error: %s", e)
            return
        if new:
            with self._lock:
                self._status["pushed"] = self._status.get("pushed", 0) + len(new)
