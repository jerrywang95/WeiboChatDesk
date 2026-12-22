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


def run():
    out = sys.stdout
    sys.stdout = sys.stderr

    def reply(**obj):
        print(json.dumps(obj, ensure_ascii=True), file=out, flush=True)

    for key in list(os.environ):
        if key.startswith("WEIBOCHATDESK_"):
            os.environ.pop(key)
    home = Path(sys.argv[1]).resolve()
    media = ROOT / "runtime" / "media"
    if (media / "ffmpeg.exe").is_file():
        os.environ["PATH"] = str(media) + os.pathsep + os.environ.get("PATH", "")
    request = json.loads(sys.stdin.readline())
    demo = request["action"] == "demo"
    cookie = ""
    if demo:
        folder = home / "preview"
        cfg = json.loads((ROOT / "demo-config.json").read_text("utf8"))
    else:
        cookie = request["cookie"]
        uid, picked = request["uid"], request["picked"]
        if (request["action"] != "enter" or not uid.isascii() or not uid.isdecimal()
                or int(uid) <= 0 or not picked or not cookie):
            raise ValueError("invalid native session")
        folder = home / ("account-" + uid)
        cfgfile = folder / "config.json"
        cfg = json.loads(cfgfile.read_text("utf8")) if cfgfile.exists() else {}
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
    read_native = (ROOT / "runtime/python.exe").is_file()
    if read_native:
        import wcd_core
        from backend import readstate, store, send, live, profiles, quoting, group_settings, config_store
        group_settings._native = config_store._native = wcd_core
        profiles._native = quoting._native = wcd_core
        readstate._native = store._native = send._native = live._native = wcd_core
    settings.DATA_DIR = folder
    wdb = settings.import_weibo()
    if read_native:
        from weibo_im import parser, crawler
        from backend import pipeline
        pipeline._native = wcd_core
        crawler._native = parser._native = wdb._native = wcd_core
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
