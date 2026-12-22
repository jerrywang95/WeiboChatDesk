# -*- coding: utf-8 -*-
"""微博「发送」：群聊 / 私信的文字、图片、文件、视频、表情。

协议是 2026-11 用网页版聊天（api.weibo.com/chat）实测抓出来的，细节见
docs/SEND-PROTOCOL.md。要点：

* 文字：`POST /webim/groupchat/send_message.json`（media_type=0）
* 图片：`fileplatform/init.json`（dm_attachment_pic）→ 分片 `uploadx.json` → 发 media_type=1
* 文件：同上，type=dm_attachment_default → media_type=5，content=文件名
* 视频：`/webim/2/multimedia/init.json` → 分片 `up.video.weibocdn.com/2/multimedia/upload.json`
  （`X-Up-Auth` 头 + 每片 `sectioncheck`=该片 md5）→ media_type=10，封面 fid 放 annotations.video_pic_fid
* 表情就是文字：`[流鼻血]` 这样的短语，media_type=0
* 私信：`POST /webim/2/direct_messages/new.json`（uid=对方 uid；发给自己也行）
* 撤回：`POST /webim/groupchat/recall.json`（gid + mid，只能撤自己发的；网页版实测）

所有接口 HTTP 200 也可能是错误（`error_code=21301` = cookie 失效），必须看响应体。
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import requests

from . import settings

log = logging.getLogger("weibochatdesk.send")
_native = None

API = "https://api.weibo.com"
SOURCE = "209678993"
VIDEO_UPLOAD_URL = "https://up.video.weibocdn.com/2/multimedia/upload.json"

MEDIA_TEXT, MEDIA_IMAGE, MEDIA_FILE, MEDIA_VIDEO = 0, 1, 5, 10
MEDIA_STICKER = 15                       # 动画表情 / 表情包（App 的 media_type=15）
MEDIA_NAMES = {MEDIA_IMAGE: "图片", MEDIA_FILE: "文件", MEDIA_VIDEO: "视频",
               MEDIA_STICKER: "表情"}

# 网页版自己的上限：图片 25MB、文件 100MB、视频 100MB / 5 分钟
MAX_IMAGE = 25 * 1024 * 1024
MAX_FILE = 100 * 1024 * 1024
MAX_VIDEO = 100 * 1024 * 1024
MAX_VIDEO_SECS = 300
# 表情包走图床 picupload（不是 fileplatform），单图 10MB 足够；实测 2.5MB GIF 正常。
MAX_STICKER = 10 * 1024 * 1024
STICKER_CONTENT = "[动画表情]"
STICKER_UPLOAD = "https://picupload.service.weibo.com/interface/pic_upload.php"
_PID_RE = re.compile(r"^[0-9A-Za-z]{16,80}$")

IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif"}
VIDEO_EXTS = {".mp4", ".m4v", ".mov"}
# 网页版图片选择器只认这几种；HEIC/HEIF 先转 JPEG 再按图片发
_WEIBO_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tif", ".tiff"}

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")


class SendError(Exception):
    """发送失败（给界面看的消息）。"""
    code = "send_failed"

    def __init__(self, message: str, *, detail: str = ""):
        super().__init__(message)
        self.detail = detail


class CookieExpiredError(SendError):
    code = "cookie_expired"


class UnsupportedFile(SendError):
    code = "unsupported"


class SendUnconfirmed(SendError):
    """最终发送超时或未返回消息 ID，需核对是否已送达。"""

    code = "send_unconfirmed"


class RecallError(SendError):
    """撤回失败（给界面看的消息）。"""

    code = "recall_failed"


class AttitudeError(SendError):
    """表态 / 取消表态失败（给界面看的消息）。"""

    code = "attitude_failed"


# 允许的表态值（官方 `/webim/query_primary_info.json` 的 attitude_config.attitudes，
# 2026-12 实测 25 个；账号/版本不同可能变，所以运行时优先读接口，这里只做兜底）。
ATTITUDE_FALLBACK = [
    "太开心", "鼓掌", "嘻嘻", "哈哈", "抱一抱", "憧憬", "哇", "666", "求饶",
    "打call", "彩虹屁", "送花花", "爱慕", "期待", "点赞", "不愧是你", "yeah",
    "比耶", "努力", "来抱抱", "给你小心心", "心", "good", "干杯", "赞啊",
]


# ── 会话 / 请求 ──────────────────────────────────────────────


def _session(cookie: str | None = None) -> requests.Session:
    if cookie is None:
        cookie, _src = settings.read_cookie()
    if not cookie:
        raise CookieExpiredError("没有可用的微博 cookie：请重新运行 setup.bat（Windows）或 setup.command（macOS）更新 Cookie；"
                                 "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
    s = requests.Session()
    s.verify = settings.tls_verify()
    s.headers.update({
        "User-Agent": UA,
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Origin": API,
        "Referer": "https://api.weibo.com/chat",
        "Cookie": cookie,
    })
    return s


def _json_or_error(resp: requests.Response, what: str, final_send: bool = False) -> dict:
    try:
        data = resp.json()
    except Exception:
        # 最终发送（send_message 等）已经到达上游：HTTP 200 但响应体被截断/不是 JSON
        # 时，消息可能已经发出去了。这种情况不能报「发送失败」诱导用户重发，
        # 必须落到「结果待核对」。明确的上游错误（4xx/5xx）仍按失败处理。
        if final_send and resp.status_code < 400:
            raise SendUnconfirmed(
                f"{what}结果未确认：微博返回了无法解析的响应（HTTP {resp.status_code}）。"
                "请到群里核对是否已发出，确认没发出再重发。",
                detail=(resp.text or "")[:300])
        raise SendError(f"{what}失败：微博返回了非 JSON 响应（HTTP {resp.status_code}）",
                        detail=(resp.text or "")[:300])
    if not isinstance(data, dict):
        if final_send:
            raise SendUnconfirmed(f"{what}结果未确认：返回格式异常，消息可能已发出。请到群里核对。",
                                 detail=str(data)[:300])
        raise SendError(f"{what}失败：返回格式异常")
    if data.get("error_code") == 21301:
        raise CookieExpiredError("微博 cookie 已过期（error_code=21301）：请重新运行 setup.bat（Windows）或 setup.command（macOS）更新 Cookie；"
                                 "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
    if resp.status_code >= 400:
        raise SendError(f"{what}失败：HTTP {resp.status_code}",
                        detail=str(data.get("error") or data)[:300])
    if data.get("error") and not data.get("result") and not data.get("id"):
        raise SendError(f"{what}失败：{data.get('error')}",
                        detail=f"error_code={data.get('error_code')}")
    return data


def sent_mid(data: dict) -> str:
    """从发送响应里取有效消息 ID（文档里 id / mid 都出现过）。"""
    if not isinstance(data, dict):
        return ""
    for key in ("id", "mid"):
        raw = data.get(key)
        if raw is None:
            continue
        s = str(raw).strip()
        if s.isdigit() and int(s) > 0:
            return s
    return ""


def _verify_sent(data: dict, what: str = "发送消息") -> dict:
    """最终发送响应验收（文字/附件/视频共用）。

    上传分片/初始化响应不适用：它们本来就不会带消息 ID（见 SEND-PROTOCOL）。
    - HTTP 200 也可能是失败：result=false / 非 0 error_code 都是明确拒绝；
    - 明确成功但没有任何消息 ID：不知道是否真发出去了 → SendUnconfirmed，
      界面要提示核对、不要自动重发，也不能报 ok。
    """
    err_code = data.get("error_code")
    reasons = []
    if err_code not in (None, "", 0, "0"):
        reasons.append(f"error_code={err_code}" + (
            f" {data.get('error')}" if data.get("error") else ""))
    res = data.get("result")
    if (res is False or res == 0
            or (isinstance(res, str) and res.strip().lower() in ("false", "0"))):
        reasons.append("result=false" + (
            f" {data.get('error')}" if data.get("error") else ""))
    if reasons:
        raise SendError(f"{what}失败：{'; '.join(reasons)}", detail=str(data)[:300])
    if not sent_mid(data):
        raise SendUnconfirmed(
            f"{what}结果未确认：微博没有返回消息 ID。请到群里核对是否已发出，"
            "确认没发出再重发（不要连续重试）",
            detail=str(data)[:300])
    return data


def _post(sess: requests.Session, url: str, data: dict, *, what: str,
          timeout: int = 30, params: dict | None = None, final_send: bool = False) -> dict:
    try:
        r = sess.post(url, data=data, params=params, timeout=timeout)
    except requests.Timeout:
        if final_send:
            raise SendUnconfirmed(
                f"{what}超时，消息可能已发出。请先核对聊天记录，确认未发出后再重发。")
        raise SendError(f"{what}超时，请重试")
    except requests.RequestException as e:
        # 写请求已经发出、读响应时连接断开（ChunkedEncodingError / ConnectionError /
        # SSLError 等）：上游可能已经收下，不能报「失败」。只有连接还没建立就失败的
        # 情况才确定没发出去——那类异常（ConnectTimeout）由 Timeout 分支处理。
        if final_send and not isinstance(e, requests.ConnectTimeout):
            raise SendUnconfirmed(
                f"{what}结果未确认：{type(e).__name__}。请到群里核对是否已发出，"
                "确认没发出再重发。", detail=str(e)[:200])
        raise SendError(f"{what}失败：{type(e).__name__}", detail=str(e)[:200])
    return _json_or_error(r, what, final_send=final_send)


# ── 文件处理 ────────────────────────────────────────────────


def _md5_file(path: str) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _ffmpeg_bin() -> str:
    exe = shutil.which("ffmpeg") or ""
    if exe:
        return exe
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return ""


def probe_video(path: str) -> tuple[int, int, float]:
    """(width, height, seconds)。ffprobe 优先，没有就用 ffmpeg -i 的 stderr 解析。"""
    probe = shutil.which("ffprobe")
    if probe:
        try:
            out = subprocess.run(
                [probe, "-v", "error", "-select_streams", "v:0",
                 "-show_entries", "stream=width,height:format=duration",
                 "-of", "json", path],
                capture_output=True, text=True, timeout=25).stdout
            d = json.loads(out or "{}")
            st = (d.get("streams") or [{}])[0]
            dur = float((d.get("format") or {}).get("duration") or 0)
            return int(st.get("width") or 0), int(st.get("height") or 0), dur
        except Exception:
            pass
    ff = _ffmpeg_bin()
    if not ff:
        return 0, 0, 0.0
    try:
        r = subprocess.run([ff, "-hide_banner", "-i", path],
                           capture_output=True, text=True, timeout=25)
        err = r.stderr or ""
        m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", err)
        dur = (int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))) if m else 0.0
        m2 = re.search(r"Video:.*?(\d{2,5})x(\d{2,5})", err)
        w, h = (int(m2.group(1)), int(m2.group(2))) if m2 else (0, 0)
        return w, h, dur
    except Exception:
        return 0, 0, 0.0


def _extract_frame(path: str, out_jpg: str, at: float = 1.0) -> bool:
    ff = _ffmpeg_bin()
    if not ff:
        return False
    try:
        r = subprocess.run([ff, "-y", "-ss", f"{max(at, 0):.2f}", "-i", path,
                            "-frames:v", "1", "-q:v", "3", out_jpg],
                           capture_output=True, timeout=40)
        return r.returncode == 0 and os.path.isfile(out_jpg) and os.path.getsize(out_jpg) > 0
    except Exception:
        return False


def _to_mp4(path: str, workdir: str) -> str:
    """mov/m4v → mp4（微博只认 mp4）。没有 ffmpeg 就直接报错。"""
    ff = _ffmpeg_bin()
    if not ff:
        raise UnsupportedFile("这个视频格式需要 ffmpeg 转码成 mp4，但本机没有找到 ffmpeg")
    out = os.path.join(workdir, Path(path).stem + ".mp4")
    r = subprocess.run([ff, "-y", "-i", path, "-c:v", "libx264", "-preset", "veryfast",
                        "-crf", "23", "-c:a", "aac", "-movflags", "+faststart", out],
                       capture_output=True, timeout=900)
    if r.returncode != 0 or not os.path.isfile(out):
        raise UnsupportedFile("视频转 mp4 失败")
    return out


def _to_jpeg(path: str, workdir: str) -> str:
    """HEIC/HEIF → JPEG（微博图片上传不认 HEIC）。"""
    out = os.path.join(workdir, Path(path).stem + ".jpg")
    try:
        from .imaging import heic_to_jpeg, is_heif
        if is_heif(path):
            heic_to_jpeg(path, out)
            if os.path.isfile(out):
                return out
    except Exception as e:
        log.warning("heic_to_jpeg: %s", e)
    try:
        from PIL import Image
        im = Image.open(path).convert("RGB")
        im.save(out, "JPEG", quality=92)
        return out
    except Exception as e:
        raise UnsupportedFile(f"这张图片无法转成 JPEG：{e}")


def detect_kind(path: str) -> str:
    ext = Path(path).suffix.lower()
    if ext in VIDEO_EXTS:
        return "video"
    if ext in IMAGE_EXTS:
        return "image"
    return "file"


# ── 上传 ────────────────────────────────────────────────────


def _desktop_upload(sess, gid, path, name, video=None):
    try:
        return _native.upload_file(sess.headers["Cookie"], int(gid), path,
                                   name or os.path.basename(path), detect_kind(path) == "image", video)
    except RuntimeError as exc:
        if str(exc) == "expired":
            raise CookieExpiredError("微博登录已过期，请重新扫码登录") from exc
        raise SendError(str(exc)) from exc


def _upload_attachment(sess: requests.Session, rid: int, is_group: bool,
                       path: str, name: str | None = None) -> str:
    """图片/文件：init → 分片 uploadx → fid。"""
    if _native is not None and is_group:
        return _desktop_upload(sess, rid, path, name)
    size = os.path.getsize(path)
    md5 = _md5_file(path)
    name = name or os.path.basename(path)
    init = _post(sess, f"{API}/webim/fileplatform/init.json", {
        "extprops": json.dumps({"uploadType": 3 if is_group else 1, "recipientId": rid},
                               separators=(",", ":")),
        "length": str(size),
        "name": name,
        "type": "dm_attachment_pic" if detect_kind(path) == "image" else "dm_attachment_default",
        "md5": md5,
        "check": md5,
        "source": SOURCE,
        "t": str(int(time.time() * 1000)),
    }, what="初始化上传")
    token = str(init.get("fileToken") or "")
    if not token:
        raise SendError("初始化上传失败：没有拿到 fileToken", detail=str(init)[:200])
    chunk = max(64, int(init.get("length") or 1024)) * 1024

    start, fid = 0, ""
    with open(path, "rb") as f:
        while start < size:
            blob = f.read(chunk)
            data = _upload_chunk(sess, token, start, blob, name, rid, size)
            if data.get("fid"):
                fid = str(data["fid"])
            start += len(blob)
    if not fid:
        raise SendError("上传完成但没有拿到 fid")
    return fid


def _upload_chunk(sess: requests.Session, token: str, start: int, blob: bytes,
                  name: str, rid: int, size: int) -> dict:
    try:
        r = sess.post(
            f"{API}/webim/uploadx.json",
            params={"source": SOURCE, "is_chunk": "1"},
            data={"source": SOURCE, "filelength": str(size), "filecheck": "",
                  "filetoken": token, "startloc": str(start),
                  "selectId": str(rid),
                  "percent": str(int(100 * (start + len(blob)) / max(size, 1)))},
            files={"file": (name, blob)},
            timeout=180)
    except requests.RequestException as e:
        raise SendError(f"上传失败：{type(e).__name__}", detail=str(e)[:200])
    return _json_or_error(r, "上传文件")


def _upload_video(sess: requests.Session, gid: int, path: str,
                  workdir: str, name: str | None = None) -> tuple[str, str]:
    """视频：返回 (video_fid, cover_fid)。cover_fid 可能为空。"""
    size = os.path.getsize(path)
    w, h, dur = probe_video(path)
    if dur > MAX_VIDEO_SECS + 1:
        raise SendError(f"视频不能超过 5 分钟（这条 {dur/60:.1f} 分钟）")
    if _native is not None:
        fid = _desktop_upload(sess, gid, path, name, (w or 640, h or 360, int(round(dur)) or 1))
    else:
        md5 = _md5_file(path)
        props = {
            "raw_md5": md5, "video_type": "dm_video", "screenshot": 0,
            "width": w or 640, "height": h or 360, "duration": int(round(dur)) or 1,
            "dm_video_props": {"togid": gid, "touid": 0, "gid": 0},
        }
        init = _post(sess, f"{API}/webim/2/multimedia/init.json", {
            "extprops": json.dumps({"uploadType": 3, "recipientId": gid}, separators=(",", ":")),
            "length": str(size), "name": name or os.path.basename(path),
            "type": "dm_attachment_video", "md5": md5, "check": md5,
            "mediaprops": json.dumps(props, separators=(",", ":")),
            "source": SOURCE,
        }, what="初始化视频上传")
        auth = str(init.get("auth") or "")
        token = str(init.get("fileToken") or "")
        if not auth or not token:
            raise SendError("初始化视频上传失败", detail=str(init)[:200])
        chunk = max(64, int(init.get("length") or 4096)) * 1024

        start, fid = 0, ""
        with open(path, "rb") as f:
            while start < size:
                blob = f.read(chunk)
                params = {"source": SOURCE, "filelength": str(size), "filecheck": md5,
                          "filetoken": token, "startloc": str(start),
                          "selectId": str(gid),
                          "percent": str(int(100 * (start + len(blob)) / max(size, 1))),
                          "check": md5, "sectioncheck": hashlib.md5(blob).hexdigest()}
                try:
                    r = sess.post(VIDEO_UPLOAD_URL, params=params, data=blob,
                                  headers={"X-Up-Auth": auth,
                                           "Content-Type": "application/octet-stream"},
                                  timeout=300)
                except requests.RequestException as e:
                    raise SendError(f"视频分片上传失败：{type(e).__name__}", detail=str(e)[:200])
                data = _json_or_error(r, "视频分片上传")
                if data.get("fid"):
                    fid = str(data["fid"])
                start += len(blob)
        if not fid:
            raise SendError("视频上传完成但没有拿到 fid")

    cover = ""
    shot = os.path.join(workdir, "cover.jpg")
    if _extract_frame(path, shot, at=min(1.0, max(dur / 3, 0.1))):
        try:
            cover = _upload_attachment(sess, gid, True, shot)
        except SendError as e:
            log.warning("视频封面跳过：%s", e)
    return fid, cover


# ── 发送 ────────────────────────────────────────────────────


def _desktop_write(action, sess, gid, payload):
    state, body = _native.write_group(action, sess.headers["Cookie"], int(gid),
                                      {k: str(v) for k, v in payload.items()})
    data = json.loads(body)
    if state == "ok":
        return data
    if state == "expired":
        raise CookieExpiredError("微博登录已过期，请重新扫码登录")
    if state == "unconfirmed":
        raise SendUnconfirmed("发送结果未确认，请先到群里核对，确认未发出后再重发。")
    data = data if isinstance(data, dict) else {}
    reason = data.get("error") or data.get("error_code") or "微博未确认，请检查网络"
    if action == "recall":
        raise RecallError(_recall_error_text(data) if data else "撤回失败，请检查网络")
    if action == "attitude":
        raise AttitudeError(f"表态失败：{reason}")
    raise SendError(f"发送消息失败：{reason}")


def _send_group(sess: requests.Session, gid: int, payload: dict) -> dict:
    if _native is not None:
        return _desktop_write("send", sess, gid, payload)
    data = dict(payload)
    data.update({"id": str(gid), "source": SOURCE, "t": str(int(time.time() * 1000))})
    resp = _post(sess, f"{API}/webim/groupchat/send_message.json", data,
                 what="发送消息", timeout=25, final_send=True)
    # 文字、图片/文件、视频的最终发送都走这里：必须确认上游真的收下了
    return _verify_sent(resp, "发送消息")


def send_group_text(gid: int, text: str, cookie: str | None = None) -> dict:
    text = (text or "").strip()
    if not text:
        raise SendError("不能发送空消息")
    sess = _session(cookie)
    return _send_group(sess, gid, {
        "content": text, "media_type": str(MEDIA_TEXT), "is_encoded": "0",
        "setTimeout": "50",
    })


# ── 撤回 ────────────────────────────────────────────────────

def _recall_error_text(data: dict) -> str:
    """把上游的撤回失败原因翻成界面能直接显示的话。

    网页版前端自己也是按 error 字符串判别（见 app.js 的 recall 方法）：
    "recall msg not allowed, over 3 mins!" / "只能撤销三分钟之内的消息"。
    """
    err = str(data.get("error") or "").strip()
    low = err.lower()
    if "over 3 mins" in low or "三分钟" in err:
        return "微博不允许撤回超过 3 分钟的消息"
    code = data.get("error_code")
    if str(code) == "21216" or "不存在" in err or "已被刪除" in err or "已被删除" in err:
        return "这条消息不存在或已经被删除（可能已经撤回过了）"
    if err:
        return f"撤回失败：{err}" + (f"（error_code={code}）" if code else "")
    return f"撤回失败：微博没有确认结果（error_code={code}）"


def recall_group_message(gid: int, mid: str, cookie: str | None = None) -> dict:
    """撤回自己发在群里的消息。

    协议（2026-12 用网页版聊天实测抓包）：
        POST /webim/groupchat/recall.json
        Content-Type: application/x-www-form-urlencoded
        gid=<群 id>&mid=<消息 mid>&source=209678993
    成功：
        {"info": {"gid": 1234567890123456, "recall_text": "你撤回了一条消息",
                  "id": 5000000000000001, "content_template": "你撤回了一条消息",
                  "content_data": "{}"},
         "result": true, "ts": 1796318815}
    失败（HTTP 仍是 200）：
        {"result": false, "request": "/groupchat/recall.json",
         "error_code": 21216, "error": "消息不存在或已被刪除"}

    注意：
    * 只能撤自己发的消息（服务端校验，别人的会报 21216）。
    * 网页版右键菜单点「撤回」没有任何二次确认，点了就发请求。
    * 撤回后服务端把原消息**就地替换成 344 通知**（同一条 mid、content 变成
      「你撤回了一条消息」），同时给在线端推 331 事件（info.ids=原 mid）。
    * 普通成员超过 3 分钟不能撤回（服务端错误 `recall msg not allowed, over 3 mins!`），
      群主/管理员实测可以撤回更早的消息——所以这里不做本地时间门槛，交给服务端判定。
    """
    try:
        gid = int(gid)
    except (TypeError, ValueError):
        raise RecallError("群 ID 不合法")
    mid = str(mid or "").strip()
    if gid <= 0:
        raise RecallError("群 ID 不合法")
    if not mid.isdigit():
        raise RecallError("消息 ID 不合法")
    sess = _session(cookie)
    if _native is not None:
        return _desktop_write("recall", sess, gid, {"mid": mid})
    try:
        r = sess.post(f"{API}/webim/groupchat/recall.json",
                      data={"gid": str(gid), "mid": mid, "source": SOURCE},
                      timeout=20)
    except requests.Timeout:
        raise RecallError("撤回超时，请重试")
    except requests.RequestException as e:
        raise RecallError(f"撤回失败：{type(e).__name__}", detail=str(e)[:200])
    try:
        data = r.json()
    except Exception:
        raise RecallError(f"撤回失败：微博返回了非 JSON 响应（HTTP {r.status_code}）",
                          detail=(r.text or "")[:300])
    if not isinstance(data, dict):
        raise RecallError("撤回失败：返回格式异常")
    if data.get("error_code") == 21301:
        raise CookieExpiredError("微博 cookie 已过期（error_code=21301）：请重新运行 setup.bat 更新 Cookie；"
                                 "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
    if r.status_code >= 400:
        raise RecallError(f"撤回失败：HTTP {r.status_code}", detail=str(data)[:300])
    # result=true 才是撤掉了；result=false / 缺字段都当失败（HTTP 200 不代表成功）
    if data.get("result") is not True and data.get("result") not in (1, "true", "True"):
        raise RecallError(_recall_error_text(data), detail=str(data)[:300])
    log.info("recalled gid=%s mid=%s", gid, mid)
    return data


def send_group_attitude(gid: int, mid: str, attitude: str, type_: int = 1,
                        cookie: str | None = None) -> dict:
    """给群消息表态 / 取消表态（网页版「表态」用的同一接口）。

    协议（2026-12 从网页版 app.js 的 Attitude 组件里找到的调用）：
        POST /webim/groupchat/attitude.json
        gid=<群 id>&mid=<消息 mid>&attitude=<表情名，不含方括号>&type=1|2&source=209678993
    * type=1 表态、type=2 取消（官方前端：已经选中同一个表态时再点 = 取消）。
    * attitude 的合法值就是官方表情表里每个短语去掉方括号（[哈哈] → 哈哈）；
      前端直接用 /api/emotions 的列表渲染选择面板。
    响应：{"result": true, ...}；HTTP 200 也可能是 result=false / error_code。
    """
    try:
        gid = int(gid)
    except (TypeError, ValueError):
        raise AttitudeError("群 ID 不合法")
    mid = str(mid or "").strip()
    name = str(attitude or "").strip()
    if gid <= 0:
        raise AttitudeError("群 ID 不合法")
    if not mid.isdigit():
        raise AttitudeError("消息 ID 不合法")
    if not name or len(name) > 32 or any(ch in name for ch in "[]\r\n"):
        raise AttitudeError("表态表情不合法")
    try:
        type_ = int(type_)
    except (TypeError, ValueError):
        type_ = 1
    if type_ not in (1, 2):
        raise AttitudeError("表态类型不合法")
    sess = _session(cookie)
    if _native is not None:
        return _desktop_write("attitude", sess, gid, {"mid": mid, "attitude": name, "type": type_})
    try:
        r = sess.post(f"{API}/webim/groupchat/attitude.json",
                      data={"gid": str(gid), "mid": mid, "attitude": name,
                            "type": str(type_), "source": SOURCE},
                      timeout=20)
    except requests.Timeout:
        raise AttitudeError("表态超时，请重试")
    except requests.RequestException as e:
        raise AttitudeError(f"表态失败：{type(e).__name__}", detail=str(e)[:200])
    try:
        data = r.json()
    except Exception:
        raise AttitudeError(f"表态失败：微博返回了非 JSON 响应（HTTP {r.status_code}）",
                            detail=(r.text or "")[:300])
    if not isinstance(data, dict):
        raise AttitudeError("表态失败：返回格式异常")
    if data.get("error_code") == 21301:
        raise CookieExpiredError("微博 cookie 已过期（error_code=21301）：请重新运行 setup.bat 更新 Cookie；"
                                 "如果使用外置 Cookie 文件，检查 config.json 的 cookie_env_path")
    if r.status_code >= 400:
        raise AttitudeError(f"表态失败：HTTP {r.status_code}", detail=str(data)[:300])
    if data.get("result") is not True and data.get("result") not in (1, "true", "True"):
        err = str(data.get("error") or "").strip()
        raise AttitudeError("表态失败" + (f"：{err}" if err else
                                         f"（error_code={data.get('error_code')}）"),
                            detail=str(data)[:300])
    log.info("attitude gid=%s mid=%s %s type=%s", gid, mid, name, type_)
    return data


def attitude_values(cookie: str | None = None) -> list[str]:
    """官方允许发送的表态值（顺序即网页版表态面板的显示顺序）。

    来源：`GET /webim/query_primary_info.json` → `attitude_config.attitudes`
    （网页版 Attitude 面板就是按这个 config 过滤表情表的）。接口失败时回落到
    ATTITUDE_FALLBACK，保证面板永远可用。
    """
    try:
        sess = _session(cookie)
        r = sess.get(f"{API}/webim/query_primary_info.json", timeout=15)
        d = r.json()
        cfg = d.get("attitude_config") if isinstance(d, dict) else None
        vals = cfg.get("attitudes") if isinstance(cfg, dict) else None
        if isinstance(vals, list):
            out, seen = [], set()
            for v in vals:
                name = str(v or "").strip()
                if name and name not in seen and len(name) <= 32:
                    seen.add(name)
                    out.append(name)
            if out:
                return out[:60]
    except Exception as e:
        log.debug("attitude config: %s", e)
    return list(ATTITUDE_FALLBACK)


def _enrich_resp(resp: dict, *, fid: str = "", media_type: int | None = None,
                 annotations: dict | None = None) -> dict:
    """发送接口的响应常常不带 fids / annotations（网页版是拿本地状态回填的）。

    我们自己知道刚上传的 fid，补进去后才能：① 落库时算出媒体地址；② 视频卡片
    有封面；③ 前端立刻按图片/文件/视频渲染。不覆盖响应里已有的值。
    """
    out = dict(resp or {})
    if fid and not out.get("fids"):
        out["fids"] = [fid]
    if annotations and not out.get("annotations"):
        out["annotations"] = annotations
    if media_type is not None and out.get("media_type") in (None, "", 0):
        out["media_type"] = media_type
    return out


def send_group_media(gid: int, path: str, kind: str = "auto",
                     cookie: str | None = None,
                     name: str | None = None) -> tuple[dict, dict]:
    """发图片/文件/视频。返回 (微博响应, 元信息)。"""
    path = str(path)
    if not os.path.isfile(path):
        raise SendError("文件不存在")
    if kind in ("", "auto"):
        kind = detect_kind(path)
    size = os.path.getsize(path)
    limit = {"image": MAX_IMAGE, "file": MAX_FILE, "video": MAX_VIDEO}.get(kind)
    if limit and size > limit:
        raise UnsupportedFile(
            f"{MEDIA_NAMES.get({'image': MEDIA_IMAGE, 'file': MEDIA_FILE, 'video': MEDIA_VIDEO}[kind], '文件')}"
            f"不能超过 {limit // (1024*1024)}MB（这个 {size/1048576:.1f}MB）")

    display = name or os.path.basename(path)
    sess = _session(cookie)
    meta = {"kind": kind, "name": display, "size": size}
    with tempfile.TemporaryDirectory(prefix="wcd-send-") as wd:
        if kind == "image" and Path(path).suffix.lower() not in _WEIBO_IMAGE_EXTS:
            path = _to_jpeg(path, wd)
            meta["converted"] = True
        elif kind == "video" and Path(path).suffix.lower() not in (".mp4", ".m4v"):
            path = _to_mp4(path, wd)
            meta["converted"] = True

        if kind == "video":
            fid, cover = _upload_video(sess, gid, path, wd, name=display)
            ann = {"webchat": 1}
            if cover:
                ann["video_pic_fid"] = cover
            resp = _send_group(sess, gid, {
                "content": "分享视频", "fids": fid, "return_detail": "1",
                "media_type": str(MEDIA_VIDEO),
                "annotations": json.dumps(ann, separators=(",", ":")),
            })
            meta["video_fid"] = fid
            meta["cover_fid"] = cover
            return _enrich_resp(resp, fid=fid, media_type=MEDIA_VIDEO,
                                annotations=ann), meta

        fid = _upload_attachment(sess, gid, True, path, name=display)
        if kind == "image":
            content, mtype = "分享图片", MEDIA_IMAGE
        else:
            content, mtype = display, MEDIA_FILE
        resp = _send_group(sess, gid, {
            "content": content, "fids": fid, "return_detail": "1",
            "media_type": str(mtype),
        })
        meta["fid"] = fid
        return _enrich_resp(resp, fid=fid, media_type=mtype), meta


# ── 表情包 / 动画表情（media_type=15）──────────────────────────
#
# 协议（2026-12 实测，见 docs/SEND-PROTOCOL.md §2.5）：
#   1. 本地图/GIF 走图床 picupload 拿 pid（不用 fileplatform 的 fid）；
#   2. send_message.json 带 media_type=15 + pids + content=[动画表情]；
#   3. 消息落成 App 的动画表情 minicard，图片仍由微博 CDN 提供。
# 群里已有的表情只要 raw 里有 pid，可直接 send_group_sticker()，不用重新上传。


def _prepare_sticker(path: str, workdir: str) -> tuple[str, str, str, int, int, int]:
    """校验并准备表情图，返回 (可用路径, MIME, 扩展名, 宽, 高, 帧数)。

    * GIF / PNG / JPEG 原样上传，不重新编码（GIF 动画不受影响）；
    * WebP / BMP / TIFF 等网页版不认的格式，动态转 GIF、静态转 PNG；
    * 校验像素/帧数，避免解压炸弹。
    """
    path = str(path)
    if not os.path.isfile(path):
        raise SendError("文件不存在")
    size = os.path.getsize(path)
    if size > MAX_STICKER:
        raise UnsupportedFile(
            f"表情不能超过 {MAX_STICKER // (1024 * 1024)}MB（这个 {size / 1048576:.1f}MB）")
    try:
        from PIL import Image
    except Exception as e:
        raise SendError(f"缺少图片解码组件 Pillow：{e}")
    try:
        with Image.open(path) as im:
            fmt = str(im.format or "").upper()
            w, h = int(im.size[0]), int(im.size[1])
            frames = max(1, int(getattr(im, "n_frames", 1) or 1))
            if w <= 0 or h <= 0:
                raise UnsupportedFile("图片尺寸无效")
            if w * h > 40_000_000:
                raise UnsupportedFile(f"图片像素过大（{w}×{h}）")
            if frames > 500:
                raise UnsupportedFile(f"动图帧数过多（{frames} 帧）")
            if fmt == "GIF":
                return path, "image/gif", ".gif", w, h, frames
            if fmt == "PNG":
                return path, "image/png", ".png", w, h, frames
            if fmt == "JPEG":
                return path, "image/jpeg", ".jpg", w, h, frames
            # 其他格式：动图转 GIF，静图转 PNG（保留透明通道）。
            if frames > 1:
                out = os.path.join(workdir, "sticker.gif")
                im.save(out, "GIF", save_all=True)
                return out, "image/gif", ".gif", w, h, frames
            out = os.path.join(workdir, "sticker.png")
            im.convert("RGBA").save(out, "PNG")
            return out, "image/png", ".png", w, h, 1
    except SendError:
        raise
    except Exception as e:
        raise UnsupportedFile(f"图片无法解码（文件可能损坏）：{e}")


def _sticker_remote_urls(pid: str, fmt: str) -> tuple[str, str, str]:
    """由 pid 推预览/中图/原图地址（上传接口不返回 URL）。"""
    ext = ".gif" if str(fmt or "").upper() == "GIF" else ".jpg"
    base = f"https://wx1.sinaimg.cn"
    return (f"{base}/orj100/{pid}{ext}",
            f"{base}/bmiddle/{pid}{ext}",
            f"{base}/large/{pid}{ext}")


def upload_sticker_pid(path: str, cookie: str | None = None) -> dict:
    """把本机图片/GIF 上传到微博图床，返回可发送的 pid 与元信息。

    接口是网页版发微博用的 ``picupload.service.weibo.com``（不是 webim 的
    fileplatform）：multipart 字段 ``pic1``，响应 ``code=A20001``，图片 id 在
    ``data.pics.pic_1.pid``。GIF 按原字节上传，动图保留。
    """
    sess = _session(cookie)
    with tempfile.TemporaryDirectory(prefix="wcd-sticker-") as wd:
        out, mime, ext, w, h, frames = _prepare_sticker(path, wd)
        data = Path(out).read_bytes()
        if len(data) > MAX_STICKER:
            raise UnsupportedFile(
                f"表情不能超过 {MAX_STICKER // (1024 * 1024)}MB")
        cb = ("http://weibo.com/aj/static/upimgback.html?_wv=5"
              "&callback=STK_ijax_%d" % int(time.time() * 1000))
        params = {
            "mime": mime, "data": "base64", "url": "0", "markpos": "1",
            "logo": "", "nick": "0", "marks": "1", "app": "miniblog", "cb": cb,
        }
        try:
            r = sess.post(
                STICKER_UPLOAD, params=params,
                files={"pic1": (f"sticker{ext}", data, mime)},
                headers={"Referer": "https://weibo.com/",
                         "Origin": "https://weibo.com"},
                timeout=60)
        except requests.Timeout:
            raise SendError("上传表情超时，请重试")
        except requests.RequestException as e:
            raise SendError(f"上传表情失败：{type(e).__name__}", detail=str(e)[:200])
        text = r.text or ""
        # 响应前面会带一段 HTML（document.domain 脚本），从第一个 JSON 对象开始解析。
        idx = text.find('{"code"')
        if idx < 0:
            idx = text.find("{")
        try:
            doc, _end = json.JSONDecoder().raw_decode(text[idx:]) if idx >= 0 else ({}, 0)
        except Exception:
            raise SendError(
                f"上传表情失败：微博返回了非 JSON 响应（HTTP {r.status_code}）",
                detail=text[:300])
        if not isinstance(doc, dict):
            raise SendError("上传表情失败：返回格式异常", detail=text[:300])
        if doc.get("code") != "A20001":
            raise SendError(
                f"上传表情失败：{doc.get('message') or doc.get('code') or '未知错误'}",
                detail=text[:300])
        pics = (doc.get("data") or {}).get("pics") or {}
        best = None
        if isinstance(pics, dict):
            for v in pics.values():
                if isinstance(v, dict) and v.get("ret") == 1 and v.get("pid"):
                    best = v
                    break
        if not best:
            raise SendError("上传表情失败：微博没有返回图片 ID", detail=text[:300])
        pid = str(best.get("pid") or "").strip()
        if not _PID_RE.fullmatch(pid):
            raise SendError("上传表情失败：返回的图片 ID 无效", detail=text[:300])
        w = int(best.get("width") or w)
        h = int(best.get("height") or h)
        thumb, bmiddle, original = _sticker_remote_urls(
            pid, "GIF" if ext == ".gif" else "JPEG")
        log.info("sticker uploaded pid=%s %sx%s frames=%s", pid, w, h, frames)
        return {"pid": pid, "format": "GIF" if ext == ".gif" else "JPEG",
                "width": w, "height": h, "frames": frames,
                "thumbnail": thumb, "bmiddle": bmiddle, "original": original}


def send_group_sticker(gid: int, pid: str, cookie: str | None = None) -> dict:
    """按动画表情（media_type=15）发送一个已在微博上的 pid。"""
    pid = str(pid or "").strip()
    if not _PID_RE.fullmatch(pid):
        raise SendError("表情图片 ID 无效")
    sess = _session(cookie)
    return _send_group(sess, gid, {
        "content": STICKER_CONTENT,
        "pids": pid,
        "return_detail": "1",
        "media_type": str(MEDIA_STICKER),
        "annotations": json.dumps(
            {"webchat": 1, "gif_source": 1, "gif_type": 3},
            separators=(",", ":")),
    })


def send_dm_text(uid: int, text: str, cookie: str | None = None) -> dict:
    text = (text or "").strip()
    if not text:
        raise SendError("不能发送空消息")
    sess = _session(cookie)
    resp = _post(sess, f"{API}/webim/2/direct_messages/new.json", {
        "text": text, "uid": str(uid), "is_encoded": "0", "decodetime": "1",
        "extensions": json.dumps({}, separators=(",", ":")),
        "source": SOURCE, "t": str(int(time.time() * 1000)),
    }, what="发送私信", timeout=25, final_send=True)
    return _verify_sent(resp, "发送私信")


def send_dm_media(uid: int, path: str, kind: str = "auto",
                  cookie: str | None = None,
                  name: str | None = None) -> tuple[dict, dict]:
    kind = detect_kind(path) if kind in ("", "auto") else kind
    sess = _session(cookie)
    display = name or os.path.basename(path)
    meta = {"kind": kind, "name": display, "size": os.path.getsize(path)}
    size = os.path.getsize(path)
    limit = {"image": MAX_IMAGE, "file": MAX_FILE, "video": MAX_VIDEO}.get(kind)
    if limit and size > limit:
        raise UnsupportedFile(f"文件不能超过 {limit // (1024*1024)}MB")
    with tempfile.TemporaryDirectory(prefix="wcd-send-") as wd:
        if kind == "image" and Path(path).suffix.lower() not in _WEIBO_IMAGE_EXTS:
            path = _to_jpeg(path, wd)
        elif kind == "video" and Path(path).suffix.lower() not in (".mp4", ".m4v"):
            path = _to_mp4(path, wd)
        if kind == "video":
            fid, cover = _upload_video_dm(sess, uid, path, wd)
            ext = {"video_pic_fid": cover} if cover else {}
            resp = _post(sess, f"{API}/webim/2/direct_messages/new.json", {
                "fids": fid, "text": "分享视频", "uid": str(uid),
                "media_type": str(MEDIA_VIDEO),
                "extensions": json.dumps(ext, separators=(",", ":")),
                "source": SOURCE, "t": str(int(time.time() * 1000)),
            }, what="发送私信视频", timeout=25, final_send=True)
            resp = _verify_sent(resp, "发送私信视频")
            return _enrich_resp(resp, fid=fid, media_type=MEDIA_VIDEO), meta
        fid = _upload_attachment(sess, uid, False, path, name=display)
        mtype = MEDIA_IMAGE if kind == "image" else MEDIA_FILE
        text = "分享图片" if kind == "image" else display
        resp = _post(sess, f"{API}/webim/2/direct_messages/new.json", {
            "fids": fid, "text": text, "uid": str(uid),
            "media_type": str(mtype),
            "extensions": json.dumps({}, separators=(",", ":")),
            "source": SOURCE, "t": str(int(time.time() * 1000)),
        }, what="发送私信", timeout=25, final_send=True)
        resp = _verify_sent(resp, "发送私信")
        return _enrich_resp(resp, fid=fid, media_type=mtype), meta


def _upload_video_dm(sess: requests.Session, uid: int, path: str,
                     workdir: str) -> tuple[str, str]:
    """私信视频：与群聊同一套 CDN，只是 extprops 的 recipientId 是 uid。"""
    # 复用群聊实现，但 dm_video_props 要指向 touid
    size = os.path.getsize(path)
    md5 = _md5_file(path)
    w, h, dur = probe_video(path)
    if dur > MAX_VIDEO_SECS + 1:
        raise SendError(f"视频不能超过 5 分钟（这条 {dur/60:.1f} 分钟）")
    props = {
        "raw_md5": md5, "video_type": "dm_video", "screenshot": 0,
        "width": w or 640, "height": h or 360, "duration": int(round(dur)) or 1,
        "dm_video_props": {"togid": 0, "touid": uid, "gid": 0},
    }
    init = _post(sess, f"{API}/webim/2/multimedia/init.json", {
        "extprops": json.dumps({"uploadType": 1, "recipientId": uid}, separators=(",", ":")),
        "length": str(size), "name": os.path.basename(path),
        "type": "dm_attachment_video", "md5": md5, "check": md5,
        "mediaprops": json.dumps(props, separators=(",", ":")),
        "source": SOURCE,
    }, what="初始化视频上传")
    auth, token = str(init.get("auth") or ""), str(init.get("fileToken") or "")
    if not auth or not token:
        raise SendError("初始化视频上传失败", detail=str(init)[:200])
    chunk = max(64, int(init.get("length") or 4096)) * 1024
    start, fid = 0, ""
    with open(path, "rb") as f:
        while start < size:
            blob = f.read(chunk)
            r = sess.post(VIDEO_UPLOAD_URL, params={
                "source": SOURCE, "filelength": str(size), "filecheck": md5,
                "filetoken": token, "startloc": str(start), "selectId": str(uid),
                "percent": str(int(100 * (start + len(blob)) / max(size, 1))),
                "check": md5, "sectioncheck": hashlib.md5(blob).hexdigest(),
            }, data=blob, headers={"X-Up-Auth": auth,
                                   "Content-Type": "application/octet-stream"}, timeout=300)
            data = _json_or_error(r, "视频分片上传")
            if data.get("fid"):
                fid = str(data["fid"])
            start += len(blob)
    if not fid:
        raise SendError("视频上传完成但没有拿到 fid")
    cover = ""
    shot = os.path.join(workdir, "cover.jpg")
    if _extract_frame(path, shot, at=min(1.0, max(dur / 3, 0.1))):
        try:
            cover = _upload_attachment(sess, uid, False, shot)
        except SendError as e:
            log.warning("视频封面跳过：%s", e)
    return fid, cover


def own_identity(cookie: str | None = None, live_status: dict | None = None) -> tuple[int, str]:
    """当前登录账号 (uid, 昵称)。实时连接已拿到就直接用，否则查接口。"""
    st = live_status or {}
    if st.get("own_uid"):
        return int(st["own_uid"]), st.get("own_name") or ""
    sess = _session(cookie)
    try:
        r = sess.get(f"{API}/webim/query_primary_info.json",
                     params={"source": SOURCE, "t": int(time.time() * 1000)}, timeout=15)
        d = _json_or_error(r, "查询登录账号")
        prof = d.get("profile") or {}
        return int(prof.get("id") or 0), str(prof.get("screen_name") or "")
    except SendError:
        raise
    except Exception:
        return 0, ""
