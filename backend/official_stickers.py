# -*- coding: utf-8 -*-
"""官方自定义表情收藏（与微博 App 账号级同步）。

接口（2026-12 抓包实测，见 ``docs/SEND-PROTOCOL.md``）：

* ``POST https://api.weibo.cn/2/!/groupchat/update_self_emotion``
* ``act=1``：把 ``emotions`` 里的表情**加入**收藏（已存在会去重并移到最前），
  响应带回**完整收藏列表**；
* ``act=0``：把收藏**替换**为 ``emotions`` 里的列表（传空数组即清空），
  响应只有 ``result``。

因此：

* 新增：``act=1`` + 一项；
* 删除：先 ``act=1`` 用**待删除的那一项**换回服务端完整列表（已存在只会去重），
  再用 ``act=0`` 把「远端列表去掉这一项」整体写回；
* 刷新：``act=1`` + 当前第一条（去重并返回完整列表）；空列表时无法安全拉取，
  需要先新增一项。

**跨设备一致性**

``act=0`` 是整表替换，所以「删本地缓存里的一项、把剩下的发回去」会丢掉手机端刚
新增的收藏。删除前先用 ``act=1`` 换回远端实时列表，再基于它计算剩余项：
手机端新增的条目会被保留。用待删除项本身作为探针还规避了另一个副作用 ——
即使它已在手机上删除，探针把它加回来后紧接着的整表替换又会把它去掉，
最终状态仍然是「已删除」。

``act=1`` 传空数组会清空收藏，不能当只读查询用；「刷新」必须用一项去换列表，
因此它**不是**无副作用的操作（探针若已在手机端删除会被加回）。这一点在接口
响应里通过 ``probe`` 明确告知前端。

安全约束：

* 会话只存本地 ``data/official_session.json``，不写日志、不返回给前端；
* 收藏条目只接受微博图床的 pid / URL，前端永远拿不到任意可注入地址；
* 所有写操作由 ``main`` 层做 Origin 校验；
* 一次操作只读一次会话，请求与本地缓存都绑定同一个账号；
* 写操作在进程内串行（``act=0`` 整表替换不能并发）。
"""
from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
from pathlib import Path
from urllib.parse import quote as _urlquote
from urllib.parse import urlparse

import requests

log = logging.getLogger("weibochatdesk.official_stickers")

API_URL = "https://api.weibo.cn/2/!/groupchat/update_self_emotion"
DEFAULT_UA = "Weibo/103101 (iPad; iOS 18.7.1; Scale/2.00)"
# 移动端公共参数（抓包原样；不含账号凭证）。
COMMON_PARAMS = {
    "aid": "01A1Ufub7hF3QtpigSaA2i_jQ0PL80d_D_s2v4XccrAdole9k.",
    "autoTranslate": "0",
    "b": "0",
    "c": "iphone",
    "dlang": "zh-Hans-CN",
    "from": "10GC199020",
    "ft": "0",
    "lang": "zh_CN",
    "launchid": "10000365--x",
    "networktype": "wifi",
    "sflag": "1",
    "skin": "default",
    "v_f": "1",
    "v_p": "93",
    "wm": "3333_2001",
}

_PID_RE = re.compile(r"^[0-9A-Za-z]{16,80}$")
_TCN_RE = re.compile(r"^https?://t\.cn/[0-9A-Za-z]+$")
_UID_RE = re.compile(r"^[0-9]{5,20}$")
_GSID_RE = re.compile(r"^[0-9A-Za-z_.\-]{20,512}$")
_S_RE = re.compile(r"^[0-9A-Za-z]{4,64}$")
_SAFE_URL_HOST_SUFFIX = ".sinaimg.cn"
_MAX_SESSION_BYTES = 4096


class OfficialError(Exception):
    """可直接展示给用户的官方收藏错误。"""

    code = "official_failed"
    status = 400


class SessionMissing(OfficialError):
    code = "official_session_missing"
    status = 400


class SessionInvalid(OfficialError):
    code = "official_session_invalid"
    status = 400


class SessionMismatch(OfficialError):
    """页面上的列表属于另一个账号：写操作必须拒绝，让页面重新加载。"""
    code = "official_session_changed"
    status = 409


class SyncNeedsItem(OfficialError):
    code = "official_sync_needs_item"
    status = 409


class NotFound(OfficialError):
    code = "official_not_found"
    status = 404


class InvalidItem(OfficialError):
    code = "official_invalid_item"
    status = 400


class ApiError(OfficialError):
    code = "official_api_error"
    status = 502


class StoreError(OfficialError):
    code = "official_store_error"
    status = 500


def check_session_uid(session: dict, expect_uid: str | None, required: bool = False) -> None:
    """页面加载列表时的账号必须和当前会话一致。

    HTTP 层在上传/删除前调用它（上传要在传图床之前就拦住）；客户端内部也用它，
    保证「一次操作只读一次会话」与「不接受过期页面」同时成立。

    ``required=True`` 表示写接口必须带上账号：升级前打开、仍在使用旧 JS 的页面拿不到
    uid，这时一律拒绝，而不是默默按「当前会话」执行。
    """
    want = str(expect_uid or "").strip()
    if not want:
        if required:
            raise SessionMismatch(
                "页面缺少官方收藏账号信息（可能是升级前打开的旧页面），请刷新页面后重试")
        return
    if want != str(session.get("uid") or ""):
        raise SessionMismatch(
            "官方收藏账号已切换：这份列表属于另一个账号，请重新加载后再操作")


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".tmp-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _valid_pid(pid: str) -> bool:
    return bool(_PID_RE.fullmatch(str(pid or "")))


def _valid_sinaimg_url(url: str) -> bool:
    try:
        p = urlparse(str(url or ""))
        host = (p.hostname or "").lower()
        return (p.scheme in ("http", "https")
                and (host == "sinaimg.cn" or host.endswith(_SAFE_URL_HOST_SUFFIX)))
    except Exception:
        return False


def _size_pair(value) -> tuple[int, int]:
    m = re.match(r"^\s*(\d+)\s*[*x×]\s*(\d+)\s*$", str(value or ""))
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)


def _derive_urls(pid: str, gif: bool) -> tuple[str, str]:
    ext = ".gif" if gif else ".jpg"
    base = "https://wx1.sinaimg.cn"
    return f"{base}/orj100/{pid}{ext}", f"{base}/large/{pid}{ext}"


def _clean_item(raw) -> dict | None:
    """把服务端/索引里的条目收敛成可安全回传的原始结构。

    官方收藏里除了 pid 图片表情，还有 ``type=134`` 的 t.cn 表情包（先存链接，
    不进本地展示）。删除接口要求把**完整列表**发回去，所以这些条目也必须
    原样保留，不能因为不是 pid 就丢掉。
    """
    if not isinstance(raw, dict):
        return None
    pid = str(raw.get("value") or raw.get("pid") or "").strip()
    if _TCN_RE.fullmatch(pid):
        gif = raw.get("gif_info") if isinstance(raw.get("gif_info"), dict) else {}
        url = str(gif.get("url") or "")
        if url and not _valid_sinaimg_url(url):
            url = ""
        out = {
            "gif_type": int(raw.get("gif_type") or 1),
            "type": int(raw.get("type") or 134),
            "value": pid,
        }
        if url:
            out["gif_info"] = {
                "gif_name": str(gif.get("gif_name") or "")[:80],
                "url": url,
            }
        return out
    if not _valid_pid(pid):
        return None
    pic = raw.get("pic_info") if isinstance(raw.get("pic_info"), dict) else {}
    thumb = str(pic.get("thumbnail_pic") or "")
    bmiddle = str(pic.get("bmiddle_pic") or "")
    original = str(pic.get("original_pic") or "")
    urls = [u for u in (thumb, bmiddle, original) if u]
    gif = any(urlparse(u).path.lower().endswith(".gif") for u in urls)
    if not urls:
        gif = int(raw.get("gif_type") or 0) == 3
    thumb = thumb if _valid_sinaimg_url(thumb) else ""
    bmiddle = bmiddle if _valid_sinaimg_url(bmiddle) else ""
    original = original if _valid_sinaimg_url(original) else ""
    if not thumb or not original:
        derived_thumb, derived_original = _derive_urls(pid, gif)
        thumb = thumb or derived_thumb
        original = original or derived_original
    if not bmiddle:
        bmiddle = thumb
    return {
        "gif_type": int(raw.get("gif_type") or (3 if gif else 0)),
        "type": int(raw.get("type") or 136),
        "value": pid,
        "pic_info": {
            "thumbnail_pic": thumb,
            "bmiddle_pic": bmiddle,
            "original_pic": original,
            "thumbnail_size": str(pic.get("thumbnail_size") or ""),
        },
    }


def _public_item(item: dict) -> dict | None:
    """只有 pid 图片能被前端展示/发送；t.cn 表情包保留在索引里回传。"""
    pid = str(item.get("value") or "")
    if not _valid_pid(pid):
        return None
    pic = item.get("pic_info") or {}
    thumb = str(pic.get("thumbnail_pic") or "")
    original = str(pic.get("original_pic") or "")
    animated = urlparse(original).path.lower().endswith(".gif") or urlparse(thumb).path.lower().endswith(".gif")
    w, h = _size_pair(pic.get("thumbnail_size"))
    return {
        "id": pid,
        "pid": pid,
        "name": "官方表情",
        "format": "GIF" if animated else "JPEG",
        "animated": animated,
        "width": w,
        "height": h,
        "source": "official",
        "preview": "/api/proxy?u=" + _urlquote(thumb, safe=""),
        "original": "/api/proxy?u=" + _urlquote(original, safe=""),
    }


class SessionStore:
    """本地移动端会话（gsid / s / uid），只用于官方收藏接口。"""

    def __init__(self, path):
        self.path = Path(path)
        self._lock = threading.RLock()

    def load(self) -> dict | None:
        with self._lock:
            try:
                raw = self.path.read_bytes()
                if len(raw) > _MAX_SESSION_BYTES:
                    raise ValueError("session file too large")
                doc = json.loads(raw.decode("utf-8"))
            except FileNotFoundError:
                return None
            except Exception as e:
                log.warning("官方收藏会话读取失败：%s", e)
                return None
            if not isinstance(doc, dict):
                return None
            uid = str(doc.get("uid") or "").strip()
            gsid = str(doc.get("gsid") or "").strip()
            s = str(doc.get("s") or "").strip()
            ua = str(doc.get("ua") or "").strip()
            if not (_UID_RE.fullmatch(uid) and _GSID_RE.fullmatch(gsid)
                    and _S_RE.fullmatch(s)):
                return None
            return {"uid": uid, "gsid": gsid, "s": s,
                    "ua": ua[:200] or DEFAULT_UA}

    def save(self, uid: str, gsid: str, s: str, ua: str = "") -> dict:
        uid = str(uid or "").strip()
        gsid = str(gsid or "").strip()
        s = str(s or "").strip()
        ua = str(ua or "").strip()[:200]
        if not _UID_RE.fullmatch(uid):
            raise SessionInvalid("uid 格式无效")
        if not _GSID_RE.fullmatch(gsid):
            raise SessionInvalid("gsid 格式无效")
        if not _S_RE.fullmatch(s):
            raise SessionInvalid("s 格式无效")
        doc = {"uid": uid, "gsid": gsid, "s": s, "ua": ua or DEFAULT_UA}
        try:
            with self._lock:
                _atomic_write(self.path,
                              json.dumps(doc, ensure_ascii=False,
                                         separators=(",", ":")).encode("utf-8"))
        except Exception as e:
            log.warning("官方收藏会话保存失败：%s", e)
            raise StoreError("保存官方收藏会话失败，请检查 data 目录权限")
        return doc

    def public(self) -> dict:
        doc = self.load()
        if not doc:
            return {"configured": False, "uid": ""}
        return {"configured": True, "uid": doc["uid"]}


class OfficialStickerStore:
    """官方收藏的本地缓存（按 uid 隔离，防止换号后串数据）。"""

    def __init__(self, root):
        self.root = Path(root)
        self.path = self.root / "index.json"
        self._lock = threading.RLock()

    def _load_doc(self) -> dict:
        try:
            doc = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return {"version": 1, "uid": "", "items": [], "updated_at": 0}
        except Exception as e:
            backup = self.path.with_name("index.json.corrupt-%d" % int(time.time()))
            try:
                os.replace(self.path, backup)
                log.warning("官方收藏缓存损坏，已备份到 %s：%s", backup.name, e)
            except Exception as be:
                log.error("官方收藏缓存损坏且无法备份：%s", be)
                raise StoreError("官方收藏缓存损坏，请检查 data 目录权限")
            return {"version": 1, "uid": "", "items": [], "updated_at": 0}
        if not isinstance(doc, dict) or not isinstance(doc.get("items"), list):
            return {"version": 1, "uid": "", "items": [], "updated_at": 0}
        return doc

    def load(self, uid: str) -> list[dict]:
        uid = str(uid or "").strip()
        with self._lock:
            doc = self._load_doc()
            if str(doc.get("uid") or "") != uid:
                return []
            out = []
            seen = set()
            for raw in doc.get("items") or []:
                item = _clean_item(raw)
                if not item or item["value"] in seen:
                    continue
                seen.add(item["value"])
                out.append(item)
            return out

    def replace(self, uid: str, items) -> list[dict]:
        uid = str(uid or "").strip()
        if not uid:
            raise SessionMissing("没有官方收藏会话")
        clean = []
        seen = set()
        for raw in items or []:
            item = _clean_item(raw)
            if not item or item["value"] in seen:
                continue
            seen.add(item["value"])
            clean.append(item)
        doc = {"version": 1, "uid": uid, "items": clean,
               "updated_at": int(time.time() * 1000)}
        try:
            with self._lock:
                _atomic_write(self.path,
                              json.dumps(doc, ensure_ascii=False, indent=1).encode("utf-8"))
        except Exception as e:
            log.warning("官方收藏缓存保存失败：%s", e)
            raise StoreError("保存官方收藏缓存失败，请检查 data 目录权限")
        return clean

    def list_public(self, uid: str) -> list[dict]:
        out = []
        for it in self.load(uid):
            p = _public_item(it)
            if p is not None:
                out.append(p)
        return out


class OfficialStickerClient:
    """官方收藏接口客户端；``http_post`` 仅用于测试注入。"""

    def __init__(self, session_store: SessionStore, store: OfficialStickerStore,
                 *, http_post=None, tls_verify: bool = True):
        self.sessions = session_store
        self.store = store
        self._http_post = http_post
        self.tls_verify = bool(tls_verify)
        # act=0 是「整表替换」：两个删除并发会互相撤销。写操作在进程内串行执行。
        self._write_lock = threading.RLock()

    def _session(self, expect_uid: str | None = None) -> dict:
        """读一次会话并固定下来：整次操作（请求 + 落库）都用这一个账号。

        ``expect_uid`` 是页面加载列表时看到的账号：当前会话换号后必须拒绝，
        否则「在 A 的页面上删 A 的表情」会落到 B 的收藏里。
        """
        session = self.sessions.load()
        if not session:
            raise SessionMissing(
                "还没有配置官方收藏会话：把微博 App 的 gsid/s/uid 写入 "
                "data/official_session.json 后重启")
        self._check_uid(session, expect_uid)
        return session

    @staticmethod
    def _check_uid(session: dict, expect_uid: str | None) -> None:
        check_session_uid(session, expect_uid)

    def _post(self, act: str, emotions: list[dict], session: dict) -> dict:
        """发一次写请求。``session`` 由调用方一次性读取，这里不再重新读会话。"""
        params = dict(COMMON_PARAMS)
        params.update({"gsid": session["gsid"], "s": session["s"],
                       "uid": session["uid"]})
        data = {
            "act": str(act),
            "emotions": json.dumps(emotions, ensure_ascii=False,
                                   separators=(",", ":")),
        }
        if self._http_post is not None:
            doc = self._http_post(params, data)
        else:
            doc = self._default_post(params, data, session.get("ua") or DEFAULT_UA)
        if not isinstance(doc, dict):
            raise ApiError("官方收藏接口返回格式异常")
        errno = doc.get("errno")
        if errno not in (None, "", 0, "0"):
            msg = str(doc.get("errmsg") or doc.get("error") or "未知错误")
            if errno in (10016, -100):
                raise SessionInvalid("官方收藏会话已失效，请重新抓取 gsid/s")
            raise ApiError(f"官方收藏接口失败：{msg}")
        if doc.get("error"):
            raise ApiError(f"官方收藏接口失败：{doc.get('error')}")
        return doc

    def _default_post(self, params: dict, data: dict, ua: str) -> dict:
        s = requests.Session()
        s.verify = self.tls_verify
        try:
            r = s.post(API_URL, params=params, data=data,
                       headers={"User-Agent": ua,
                                "Accept": "application/json",
                                "Content-Type":
                                    "application/x-www-form-urlencoded; charset=utf-8"},
                       timeout=30)
        except requests.RequestException as e:
            raise ApiError(f"官方收藏接口连接失败：{type(e).__name__}")
        if r.status_code >= 400:
            raise ApiError(f"官方收藏接口失败：HTTP {r.status_code}")
        try:
            return r.json()
        except Exception:
            raise ApiError("官方收藏接口返回了非 JSON 响应")

    @staticmethod
    def _minimal(pid: str) -> dict:
        return {"gif_type": 3, "value": pid, "id": 0, "type": 136,
                "forbid": False, "price": 0}

    def _current(self, expect_uid: str | None = None) -> tuple[dict, list[dict]]:
        session = self._session(expect_uid)
        return session, self.store.load(session["uid"])

    def _remote_list(self, session: dict, pid: str) -> list[dict]:
        """用 ``act=1`` 加入 ``pid`` 换回服务端**完整列表**（原始条目，不清洗）。

        接口没有只读列表，只能用「加入一项」换列表。已经存在的一项只会被去重并
        移到最前；用待删除的那一项当探针时，即便它已在手机上被删掉，随后那次
        整表替换也会把它去掉，最终状态仍然是「已删除」。
        """
        doc = self._post("1", [self._minimal(pid)], session)
        emotions = doc.get("emotions")
        if not isinstance(emotions, list):
            raise ApiError("官方收藏接口没有返回收藏列表")
        return emotions

    def snapshot(self) -> dict:
        """一次会话读取 + 一次缓存读取，避免「列表来自 A、状态来自 B」。"""
        session = self.sessions.load()
        if not session:
            return {"configured": False, "uid": "", "items": [], "hidden": 0}
        raw = self.store.load(session["uid"])
        items = [p for p in (_public_item(it) for it in raw) if p is not None]
        return {"configured": True, "uid": session["uid"], "items": items,
                "hidden": max(0, len(raw) - len(items))}

    def list_items(self) -> list[dict]:
        return self.snapshot()["items"]

    def add(self, pid: str, session: dict | None = None,
            expect_uid: str | None = None) -> dict:
        """加入一个表情。``session`` 可由调用方传入（例如上传前已校验过的账号）。"""
        pid = str(pid or "").strip()
        if not _valid_pid(pid):
            raise InvalidItem("表情图片 ID 无效")
        with self._write_lock:
            session = session or self._session(expect_uid)
            self._check_uid(session, expect_uid)
            doc = self._post("1", [self._minimal(pid)], session)
            emotions = doc.get("emotions")
            if not isinstance(emotions, list):
                raise ApiError("官方收藏接口没有返回收藏列表")
            items = self.store.replace(session["uid"], emotions)
            found = next((it for it in items if it["value"] == pid), None)
            public = _public_item(found) if found else None
            if public is None:
                raise ApiError("官方收藏接口没有确认这个表情")
            return public

    def delete(self, pid: str, expect_uid: str | None = None) -> None:
        """删除一个表情。

        ``act=0`` 要求回传完整列表，本地缓存可能已经落后（手机端新增/删除），
        所以先用待删除项换回远端实时列表，再基于它做整表替换：
        手机端新增的收藏不会被静默覆盖。

        **已知窗口**：两次请求之间手机端新增的收藏仍会丢——这是「整表替换」协议的
        固有限制（没有任何版本号可带）。窗口只有一次请求（探针 → 写回），没有固定时长；两次请求之间
        手机端删除目标项时，探针会把它加回，所以第二次写**只发一次、不重放**：
        结果不明时如实报错并提示去 App 确认，避免用旧列表覆盖新数据。
        """
        pid = str(pid or "").strip()
        if not _valid_pid(pid):
            raise InvalidItem("表情图片 ID 无效")
        with self._write_lock:
            session = self._session(expect_uid)
            try:
                remote = self._remote_list(session, pid)
            except (SessionInvalid, SessionMissing):
                raise
            except Exception as e:
                # 这一步本身会「加入待删项」换回列表：传输失败时远端可能已经变了，
                # 不能只报一个超时让用户以为什么都没发生。
                raise ApiError(
                    f"读取官方收藏失败（{type(e).__name__}）：收藏可能已经变化，"
                    f"请先到手机 App 核对，不要直接重复删除")
            if not any(isinstance(it, dict) and str(it.get("value") or "") == pid
                       for it in remote):
                raise NotFound("这个表情不在官方收藏里")
            remaining = [it for it in remote
                         if not (isinstance(it, dict) and str(it.get("value") or "") == pid)]
            try:
                self._replace(session, remaining)
            except (SessionInvalid, SessionMissing) as e:
                # 会话在两次写之间失效：probe 可能已经把目标加回，远端状态不确定
                raise type(e)(f"{e}（收藏可能已变化，请先到手机 App 核对）")
            except OfficialError as e:
                raise ApiError(
                    f"{e}（删除没有确认成功：可能已经生效，也可能没有。"
                    f"如果这个表情已在手机上删除，探针还可能把它加回了收藏——"
                    f"请到手机 App 里核对；本页「同步」也会写入，可能再把它加回一次）")
            self.store.replace(session["uid"], remaining)

    def _replace(self, session: dict, remaining: list[dict]) -> None:
        """``act=0`` 整表替换，**只发一次**。

        不重试：连接超时/响应丢失时无法知道第一次写是否已经生效，重放旧列表会把
        期间手机端新增的收藏覆盖掉（且调用方会收到「成功」）。宁可把「结果未确认」
        如实报给用户，让他刷新/在 App 里核对。
        """
        try:
            doc = self._post("0", remaining, session)
        except SessionInvalid:
            raise
        except OfficialError:
            raise
        except Exception as e:        # 传输异常：结果未知
            raise ApiError(f"官方收藏接口失败：{type(e).__name__}")
        if doc.get("result") is not True:
            raise ApiError("官方收藏接口没有确认删除")

    def refresh(self, expect_uid: str | None = None) -> dict:
        """用一条已有表情换回完整列表。

        返回 ``{"items": [...], "probe": {...}}``：``probe`` 是这次用作探针的表情，
        前端据此提示「如果它已在手机上删除，会被重新加回」——这个接口没有只读列表，
        刷新本身就是一次「加入」操作，不能当成无副作用的版本检查。
        """
        with self._write_lock:
            session, items = self._current(expect_uid)
            first = next((it for it in items if _valid_pid(it.get("value") or "")), None)
            if first is None:
                raise SyncNeedsItem(
                    "本地还没有图片表情缓存。先在 App 或这里添加一个图片/GIF 表情，"
                    "再点同步；接口没有单独的只读列表，只能用“加一项”换回完整列表")
            remote = self._remote_list(session, first["value"])
            stored = self.store.replace(session["uid"], remote)
            out = [p for p in (_public_item(it) for it in stored) if p is not None]
            return {"items": out, "probe": _public_item(first)}
