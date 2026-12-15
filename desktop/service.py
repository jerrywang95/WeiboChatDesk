"""Private stdio bridge. Only the native launcher supplies a login session."""
import json
import os
from pathlib import Path
import secrets
import socket
import sys
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


def guarded(app, port, ticket):
    from starlette.requests import HTTPConnection
    from starlette.responses import RedirectResponse, Response
    host = f"127.0.0.1:{port}"
    origin = "http://" + host
    session = secrets.token_urlsafe(32)
    key = "desk_" + str(port)

    async def gate(scope, receive, send):
        nonlocal ticket
        if scope["type"] == "lifespan":
            return await app(scope, receive, send)
        req = HTTPConnection(scope)
        valid = req.headers.get("host") == host and req.headers.get("origin", origin) == origin
        if valid and scope["type"] == "http" and ticket and scope["path"] == "/open/" + ticket:
            ticket = None
            res = RedirectResponse("/", headers={"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"})
            res.set_cookie(key, session, httponly=True, samesite="strict")
            return await res(scope, receive, send)
        if not valid or req.cookies.get(key) != session:
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 1008})
            return await Response(status_code=403)(scope, receive, send)
        return await app(scope, receive, send)
    return gate


def identify(cookie):
    from backend.weibo_groups import validate_cookie, fetch_joined_groups
    uid, name = validate_cookie(cookie)
    if not uid.isdecimal() or int(uid) <= 0:
        raise ValueError("invalid account")
    groups = fetch_joined_groups(cookie)
    return uid, name, {str(int(g["id"])): g for g in groups}


def select(groups, ids):
    if not ids or any(k not in groups for k in ids):
        raise ValueError("invalid selection")
    return [groups[k] for k in dict.fromkeys(ids)]


def run():
    out = sys.stdout
    sys.stdout = sys.stderr

    def reply(**obj):
        print(json.dumps(obj, ensure_ascii=True), file=out, flush=True)

    for key in list(os.environ):
        if key.startswith("WEIBOCHATDESK_"):
            os.environ.pop(key)
    home = Path(sys.argv[1]).resolve()
    request = json.loads(sys.stdin.readline())
    demo = request["action"] == "demo"
    cookie = ""
    if demo:
        folder = home / "preview"
        cfg = json.loads((ROOT / "demo-config.json").read_text("utf8"))
    else:
        cookie = request["cookie"]
        from backend.weibo_groups import GroupApiError
        try:
            uid, name, groups = identify(cookie)
        except GroupApiError as exc:
            if exc.code == "cookie_expired":
                reply(waiting=True)
            else:
                reply(error="微博暂时无法验证账号，请检查网络或重新登录。")
            return
        except Exception:
            reply(error="微博登录验证或群列表获取失败，请检查网络并重新登录。")
            return
        folder = home / ("account-" + uid)
        cfgfile = folder / "config.json"
        cfg = json.loads(cfgfile.read_text("utf8")) if cfgfile.exists() else {}
        reply(name=name, account=uid, groups=[
            dict(id=k, name=g.get("name") or k, count=g.get("member_count") or 0,
                 selected=int(k) in cfg.get("watched_gids", [])) for k, g in groups.items()])
        picked = select(groups, json.loads(sys.stdin.readline())["ids"])
        cfg.update(watched_gids=[int(g["id"]) for g in picked], send_enabled=True)
    folder.mkdir(parents=True, exist_ok=True)
    os.chdir(folder)
    db = folder / "messages.db"
    if demo and not db.exists():
        from scripts import make_demo_db
        sys.argv = ["demo", "--db", str(db), "--profiles", str(folder / "profiles")]
        make_demo_db.main()
    listener = socket.socket()
    try:
        listener.bind(("127.0.0.1", cfg.get("port", 0) if not demo else 0))
    except OSError:
        listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    cfg.update(db_path=str(db), media_root=str(folder / "media"), cache_root=str(folder / "cache"),
               profiles_dir=str(folder / "profiles"), read_state_db=str(folder / "read.db"),
               open_browser=False, host="127.0.0.1", port=port, tls_verify=True, cookie_env_path="")
    config = folder / "config.json"
    tmp = config.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf8")
    tmp.replace(config)
    os.environ["WEIBOCHATDESK_CONFIG"] = str(config)
    from backend import settings
    settings.DATA_DIR = folder
    wdb = settings.import_weibo()
    if not demo:
        # Use the WebView session in memory. Do not copy cookies into SQLite.
        wdb.get_cookie = lambda: cookie
        from scripts.first_setup import _save_group_info
        _save_group_info(cfg, ROOT, picked)
    from backend import main
    import uvicorn
    ticket = secrets.token_urlsafe(32)
    server = uvicorn.Server(uvicorn.Config(guarded(main.app, port, ticket),
        host="127.0.0.1", port=port, access_log=False, log_level="warning", timeout_graceful_shutdown=3))

    def supervise():
        while not server.started and not server.should_exit:
            time.sleep(.04)
        if server.started:
            reply(url=f"http://127.0.0.1:{port}/open/{ticket}", profile=folder.name)
        sys.stdin.readline()  # Also stops on parent process exit.
        server.should_exit = True

    threading.Thread(target=supervise, daemon=True).start()
    server.run(sockets=[listener])


if __name__ == "__main__":
    run()
