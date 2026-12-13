# -*- coding: utf-8 -*-
"""WeiboChatDesk 首次配置向导（给分享包的新用户用）。

流程：
  1. 粘贴微博 Cookie → 联网验证（TLS 校验始终开启，凭证只发给 api.weibo.com）
  2. 列出你已加入的群 → 勾选要监控的群（只接受已加入的群）
  3. 全部成功后才写入 config.json
运行：双击 setup.bat（Windows）或 setup.command（macOS）。
也可用项目虚拟环境的 Python 运行 scripts/first_setup.py。

退出码：0=完成；1=未完成/失败（可重跑）；130=用户取消。
任何失败/取消都不会留下一个「看起来有效」的 config.json。
"""
from __future__ import annotations

import getpass
import json
import sys
import warnings
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# 共享实现：首次向导和网页「监控群设置」使用同一套请求边界 / 原子写入，
# 协议与安全边界只维护一份。
from backend.config_store import atomic_write_json as _atomic_write_json
from backend.weibo_groups import (
    _api_get_json,
    fetch_joined_groups,
    validate_cookie,
)

# 让向导的中文在 chcp 65001 控制台（setup.bat 设置）下正常显示
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

EXIT_OK = 0
EXIT_INCOMPLETE = 1
EXIT_CANCELLED = 130


class Cancelled(Exception):
    """用户主动退出（q / Ctrl+C）。"""


class StepFailed(Exception):
    """步骤失败但用户没有取消（需要重跑）。"""


def _hr():
    print("-" * 62)


def _ask(prompt: str) -> str:
    try:
        return input(prompt)
    except (EOFError, KeyboardInterrupt):
        raise Cancelled()


def _ask_secret(prompt: str) -> str:
    """不回显读取凭证。

    绝不退回会回显的 input：拿不到可用终端时安全失败（提示改用正常终端），
    而不是把用户粘贴的 Cookie 明文显示在屏幕上/写进日志。
    """
    try:
        with warnings.catch_warnings():
            # getpass 在没有 tty 时会发 GetPassWarning 并退回到回显 input
            warnings.simplefilter("error", getpass.GetPassWarning)
            return getpass.getpass(prompt)
    except (EOFError, KeyboardInterrupt):
        raise Cancelled()
    except getpass.GetPassWarning:
        raise StepFailed("当前终端不支持安全输入（不回显）。请在 Windows 的 cmd/PowerShell "
                         "运行 setup.bat，或在 macOS 终端运行 bash setup.command。")
    except Exception as e:
        raise StepFailed(f"无法安全读取输入（{type(e).__name__}）。请在 Windows 的 "
                         "cmd/PowerShell 运行 setup.bat，或在 macOS 终端运行 bash setup.command。")


def _resolve(root: Path, value: str) -> Path:
    p = Path(str(value or ""))
    return p if p.is_absolute() else (root / p)


def _load_json(path: Path) -> dict:
    try:
        d = json.loads(path.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except FileNotFoundError:
        return {}
    except Exception:
        return {}


def _load_existing_config(path: Path) -> dict:
    """读取用户已有的 config.json。损坏时明确失败，绝不静默当成空配置覆盖。"""
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {}
    except Exception as e:
        raise StepFailed(f"已有 config.json 无法读取（{type(e).__name__}）："
                         "为避免覆盖它，向导已停止。请检查文件权限后重试。")
    try:
        d = json.loads(raw)
    except Exception:
        raise StepFailed("已有 config.json 不是有效 JSON（可能已损坏）：为避免覆盖它，"
                         "向导已停止。请先备份并修复/删除该文件，再重新运行 setup.bat（Windows）或 setup.command（macOS）。")
    if not isinstance(d, dict):
        raise StepFailed("已有 config.json 的顶层不是对象：为避免覆盖它，向导已停止。"
                         "请先备份并修复/删除该文件，再重新运行 setup.bat（Windows）或 setup.command（macOS）。")
    return d


def _base_config(root: Path) -> dict:
    """config.example.json 的副本；不存在时用最小默认值（不落盘）。"""
    cfg = _load_json(root / "config.example.json")
    cfg.setdefault("db_path", "data/weibo_im.db")
    cfg.setdefault("media_root", "data/media")
    cfg.setdefault("host", "127.0.0.1")
    cfg.setdefault("port", 8766)
    cfg.setdefault("watched_gids", [])
    cfg.setdefault("send_enabled", True)
    return cfg


# ── 凭证读取（外置 cookie 优先，与正式启动一致）─────────────────


def _cookie_from_env_file(cfg: dict, root: Path) -> str:
    raw = str(cfg.get("cookie_env_path") or "").strip()
    if not raw:
        return ""
    p = _resolve(root, raw)
    try:
        for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if line.startswith("WEIBO_COOKIE"):
                _, _, val = line.partition("=")
                val = val.strip().strip('"').strip("'")
                if val:
                    return val
    except Exception:
        pass
    return ""


def _use_db(path: Path):
    """切到指定库文件；若进程里已有旧连接先丢掉（向导可能被测试/同进程复用）。"""
    import weibo_im.db as wdb
    wdb.set_db_path(str(path))
    try:
        wdb._local.conn = None
    except Exception:
        pass
    return wdb


def _cookie_from_db(cfg: dict, root: Path) -> str:
    dbp = str(cfg.get("db_path") or "").strip()
    if not dbp:
        return ""
    p = _resolve(root, dbp)
    if not p.is_file():
        return ""
    try:
        wdb = _use_db(p)
        return wdb.get_cookie() or ""
    except Exception:
        return ""


def _current_cookie(cfg: dict, root: Path) -> tuple[str, str]:
    c = _cookie_from_env_file(cfg, root)
    if c:
        return c, "外置 cookie 文件"
    c = _cookie_from_db(cfg, root)
    if c:
        return c, "本地数据库"
    return "", ""


# ── 微博接口（共享实现：backend/weibo_groups.py）────────────────
# _api_get_json / validate_cookie / fetch_joined_groups 在文件顶部导入；
# 它们只访问 api.weibo.com、不跟随重定向，并由调用方显式开启 TLS 校验。


# ── 步骤 ─────────────────────────────────────────────────────


def step_cookie(cfg: dict, root: Path) -> tuple[str, bool]:
    """返回 (cookie, 是否需要写库保存)。取消抛 Cancelled。"""
    print()
    _hr()
    print("【第 2 步 · 设置微博 Cookie】")
    print("Cookie 是你自己账号的登录凭证：网页版 https://weibo.com 登录后，按 F12 →")
    print("Network（网络）标签 → 刷新页面 → 点任意一个请求 → 复制请求头里 Cookie 的整行值。")
    print("（提示：Cookie 只会保存在你本机，请勿发给任何人；每个人用自己的账号。）")
    _hr()
    current, source = _current_cookie(cfg, root)
    valid_current = False
    if current:
        try:
            uid, name = validate_cookie(current)
            valid_current = True
            print(f"当前已配置 Cookie（{source}），账号：{name}（uid={uid}）✓ 仍有效")
        except Exception as e:
            print(f"当前 Cookie 不可用（{source}）：{e}")
            print("需要粘贴一个新的 Cookie 才能继续。")
    while True:
        val = _ask_secret("粘贴新 Cookie（不回显；直接回车=保持当前，输入 q 取消）:\n> ").strip()
        if val.lower() == "q":
            raise Cancelled()
        if not val:
            if valid_current:
                return current, False
            print("还没有可用的 Cookie，请粘贴。")
            continue
        print("校验中…")
        try:
            uid, name = validate_cookie(val)
        except Exception as e:
            print(f"✗ 校验失败：{e}")
            print("  请重新复制完整一行再试，或输入 q 退出。")
            continue
        print(f"✓ Cookie 有效，登录账号：{name}（uid={uid}）")
        return val, True


def _choose(cfg: dict, groups: list[dict]) -> list[dict]:
    """解析用户选择：只接受列表里的序号/群号；去重；无效输入重试。"""
    try:
        cur = [int(x) for x in (cfg.get("watched_gids") or [])]
    except (TypeError, ValueError):
        cur = []
    cur_set = set(cur)
    by_id = {int(g["id"]): g for g in groups}
    if cur:
        names = "、".join(f"{by_id[c].get('name') or '(无名)'}({c})" if c in by_id else str(c)
                          for c in cur)
        print("当前监控：" + names)
    while True:
        val = _ask("输入要监控的群的序号（多选用逗号分隔）或群号，直接回车=保持不变，q 取消:\n> ").strip()
        if val.lower() == "q":
            raise Cancelled()
        if not val:
            kept = [by_id[c] for c in cur if c in by_id]
            missing = [c for c in cur if c not in by_id]
            if kept and not missing:
                return kept
            if kept and missing:
                # 直接回车“保持不变”却会悄悄少监控几个群：先把要移除的群列出来，
                # 默认继续（只保留可用群），输入 n 可以回到列表重新选。
                print("注意：以下已配置的群不在本次「已加入」列表里，继续将不再监控："
                      + "、".join(str(c) for c in missing))
                ans = _ask("将只保留 " + "、".join(
                    f"{g.get('name') or '(无名)'}({g['id']})" for g in kept)
                    + "。输入 n 重新选择，其它任意键继续: ").strip().lower()
                if ans in ("n", "no", "否"):
                    continue
                return kept
            if cur_set:
                print("当前监控的群不在这次可选的已加入群列表里，不能原样保留；"
                      "请至少选择一个群（或输入 q 取消）。")
            else:
                print("首装至少选择一个已加入的群。")
            continue
        picked, bad = [], []
        for tok in val.replace("，", ",").split(","):
            tok = tok.strip()
            if not tok:
                continue
            if tok.isdigit() and int(tok) in by_id:          # 群号
                g = by_id[int(tok)]
            elif tok.isdigit() and 1 <= int(tok) <= len(groups):   # 序号
                g = groups[int(tok) - 1]
            else:
                bad.append(tok)
                continue
            gid = int(g["id"])
            if gid not in [int(x["id"]) for x in picked]:
                picked.append(g)
        if bad:
            print("无效选择：" + "、".join(bad) + "（只能选列表里已加入的群）")
            continue
        if not picked:
            print("没有解析到有效的选择，请重新输入。")
            continue
        return picked


def step_groups(cfg: dict, cookie: str) -> list[dict]:
    print()
    _hr()
    print("【第 3 步 · 选择要监控的群】")
    while True:
        try:
            groups = fetch_joined_groups(cookie)
        except Exception as e:
            print(f"拉取群列表失败：{e}")
            ans = _ask("回车重试，输入 q 取消: ").strip().lower()
            if ans == "q":
                raise Cancelled()
            continue
        if not groups:
            print("没有查到已加入的群。请确认这个 Cookie 对应账号确实加入过群聊。")
            ans = _ask("回车重试，输入 q 取消: ").strip().lower()
            if ans == "q":
                raise Cancelled()
            continue
        break

    for i, g in enumerate(groups, 1):
        print(f"  {i:>2}. {g.get('name') or '(无名)'}   群号 {g.get('id')}   成员 {g.get('member_count')}")
    _hr()
    print("提示：① 可多选（逗号分隔，如 1,3）；")
    print("      ② 选 2 个群会解锁「合并时间线」——群列表顶部出现入口，")
    print("         左右双栏共用一条时间轴，同时看两个群的实时消息。")
    return _choose(cfg, groups)


def _confirm_db_source(cfg: dict, root: Path) -> None:
    """新凭证要写本地库、而配置还有外置 cookie 源时，明确征得同意。"""
    raw = str(cfg.get("cookie_env_path") or "").strip()
    print()
    _hr()
    print("注意：当前配置指定了外置 cookie 文件：")
    print(f"  {_resolve(root, raw)}")
    print("新粘贴的 Cookie 会保存到本地数据库，并成为之后的 Cookie 来源；")
    print("保存成功后，配置里的 cookie_env_path 会被清空（外置文件本身保持原样，不会被删改）。")
    print("如果外置文件之后仍被当成来源，你新换的账号不会生效。")
    ans = _ask("确认改用本地数据库？输入 Y 继续，其他任意键取消: ").strip().lower()
    if ans not in ("y", "yes"):
        raise Cancelled()


def _save_cookie(cfg: dict, root: Path, cookie: str, need_save: bool) -> None:
    if not need_save:
        return
    dbp = str(cfg.get("db_path") or "").strip()
    if not dbp:
        raise StepFailed("配置里没有 db_path，无法保存 Cookie")
    p = _resolve(root, dbp)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        wdb = _use_db(p)
        wdb.init_db()
        wdb.set_cookie(cookie)
    except Exception as e:
        raise StepFailed(f"Cookie 保存失败（{type(e).__name__}），请检查目录写权限后重试")


def _restore_db_cookie(cfg: dict, root: Path, old_cookie: str) -> None:
    """配置提交失败时把本地库里的凭证恢复成原值（尽最大努力）。"""
    try:
        wdb = _use_db(_resolve(root, cfg["db_path"]))
        wdb.init_db()
        wdb.set_cookie(old_cookie)
    except Exception:
        pass


def _save_group_info(cfg: dict, root: Path, picked: list[dict]) -> None:
    """群信息写库是锦上添花：失败不影响「配置已完成」。"""
    try:
        wdb = _use_db(_resolve(root, cfg["db_path"]))
        rows = [{
            "gid": g.get("id"), "name": g.get("name") or "", "avatar": g.get("avatar") or "",
            "round_avatar": g.get("round_avatar") or "", "member_count": g.get("member_count") or 0,
            "max_member": g.get("max_member") or 0, "owner_id": g.get("owner_id") or 0,
            "admins": None, "summary": g.get("summary") or "", "group_type": g.get("group_type") or 0,
            "super_group_type": g.get("super_group_type") or 0, "status": g.get("status") or 0,
            "validate_type": g.get("validate_type") or 0, "raw_json": json.dumps(g, ensure_ascii=False),
        } for g in picked]
        wdb.save_groups(rows)
        print("✓ 群信息已写入本地库（界面将直接显示群名）")
    except Exception as e:
        print(f"（群信息入库跳过：{type(e).__name__}）")


def main(root=None) -> int:
    root = Path(root) if root else ROOT
    cfg_path = root / "config.json"
    print("=" * 62)
    print("  WeiboChatDesk 微博群聊本地工具 · 首次配置向导")
    print("=" * 62)
    existing = cfg_path.is_file()
    cfg = _base_config(root)
    try:
        if existing:
            cfg.update(_load_existing_config(cfg_path))
            print("[1/3] 检测到已有 config.json：完成前不会改动它（取消/失败会原样保留）")
        else:
            print("[1/3] 首次配置：全部步骤成功后才写入 config.json")

        cookie, need_save = step_cookie(cfg, root)
        picked = step_groups(cfg, cookie)
        want = [int(g["id"]) for g in picked]
        # 写前统一验证：绝不能把空群列表写进配置
        if not want:
            raise StepFailed("没有选择任何监控群，未写入配置。请重新运行 setup.bat（Windows）或 setup.command（macOS），选择至少一个群。")
        if need_save and str(cfg.get("cookie_env_path") or "").strip():
            _confirm_db_source(cfg, root)
            # 只在内存里改；真正生效要等下面 config.json 原子提交成功
            cfg["cookie_env_path"] = ""
        old_cookie = _cookie_from_db(cfg, root) if need_save else ""
        _save_cookie(cfg, root, cookie, need_save)
        # 合并写回：保留用户原有的其他配置项，只更新监控群；
        # 只有用户确认改来源时，才在同一个原子提交里清空 cookie_env_path。
        cfg["watched_gids"] = want
        # 并发修改保护：写回前重读磁盘配置，把队列里这次要改的字段合并进「最新版本」。
        # 旧实现直接原子写启动时读到的整份旧快照——向导等待期间别的窗口把发送开关
        # 关掉、改了端口/主题，都会被原样写回。
        try:
            latest = _load_json(cfg_path) if cfg_path.is_file() else {}
        except Exception:
            latest = {}
        if isinstance(latest, dict) and latest:
            merged = dict(latest)
            for k, v in cfg.items():
                if k in ("watched_gids", "cookie_env_path"):
                    continue
                if k not in merged:          # 向导新增的缺省字段才补，已有的一律以磁盘为准
                    merged[k] = v
            merged["watched_gids"] = want
            if str(cfg.get("cookie_env_path") or "") == "" and str(latest.get("cookie_env_path") or "") != "":
                # 只有本次确认改用库内 Cookie 时才清空外置来源
                merged["cookie_env_path"] = ""
            cfg = merged
        try:
            _atomic_write_json(cfg_path, cfg)
        except Exception:
            if need_save:
                _restore_db_cookie(cfg, root, old_cookie)
            raise StepFailed("config.json 写入失败（目录权限/磁盘问题），未完成配置；"
                             "本地库里的旧凭证已尽可能恢复，请检查后重试。")
        # 回读校验：只有确实保存成功才提示完成
        saved = _load_json(cfg_path)
        if [int(x) for x in (saved.get("watched_gids") or [])] != want:
            raise StepFailed("配置写入后回读校验失败，请检查目录写权限")
        _save_group_info(cfg, root, picked)
    except Cancelled:
        print("\n已取消：没有写入或改动 config.json。重新运行 setup.bat（Windows）或 setup.command（macOS）即可再来。")
        return EXIT_CANCELLED
    except StepFailed as e:
        print(f"\n✗ 未完成：{e}")
        print("  config.json 没有被写成“看起来可用”的状态；请重新运行 setup.bat（Windows）或 setup.command（macOS）。")
        return EXIT_INCOMPLETE
    except KeyboardInterrupt:
        print("\n已取消：没有写入或改动 config.json。")
        return EXIT_CANCELLED

    print()
    _hr()
    print("全部完成！接下来：")
    print("  1. 双击 start.bat（Windows）或 start.command（macOS）启动服务（首次会自动安装依赖）")
    port = int(saved.get("port") or 8766)
    host = saved.get("host") or "127.0.0.1"
    from backend import settings as backend_settings
    print(f"  2. 浏览器访问 {backend_settings.access_url(host, port)}")
    print("  3. 新消息会开始实时接收并归档；首次历史补抓需要一点时间，进度看窗口日志")
    if need_save:
        print("  · 历史补抓和实时接收使用你刚保存的 Cookie；过期时重跑 setup.bat（Windows）或 setup.command（macOS）更新")
    if len(want) >= 2:
        print("  · 已选多个群：群列表顶部有「合并时间线」入口，共用一条时间轴（选两个群时为左右双栏）")
    if not saved.get("send_enabled"):
        print("  6. 发送消息已关闭（send_enabled=false）：输入栏不会出现，发送接口也会拒收；")
        print("     想恢复就把它改回 true 再重启（用你自己账号发送，请谨慎）。")
    print("  想先不登录看看界面：双击 demo.bat（Windows）或 demo.command（macOS），查看示例数据，不碰真实账号/数据。")
    _hr()
    return EXIT_OK


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已取消：没有写入或改动 config.json。")
        sys.exit(EXIT_CANCELLED)
