"""数据库设计 — SQLite + FTS5"""
from __future__ import annotations

import json
import re
import time
import logging
import sqlite3
import threading
from pathlib import Path
from typing import Any

from .types import (
    msg_type_name, msg_type_slug, media_type_name, is_redpacket,
)

log = logging.getLogger("weibo_im.db")

_native = None
_local = threading.local()
_DB_PATH: str | None = None


class DBWriteError(Exception):
    """写库失败（磁盘满 / 库被锁 / 约束冲突以外的错误）。

    与「重复消息」严格区分：重复是正常去重（save_message 返回 False），
    写失败必须让上层知道，否则同步会把失败当成功。
    """

    pass


def set_db_path(path: str):
    global _DB_PATH
    _DB_PATH = str(path)


def get_conn() -> sqlite3.Connection:
    if not hasattr(_local, "conn") or _local.conn is None:
        if not _DB_PATH:
            raise RuntimeError("DB path not set")
        conn = sqlite3.connect(_DB_PATH)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        _local.conn = conn
    return _local.conn


def _ensure_group_mid_columns(conn):
    """为已有 groups 表补 min_mid/max_mid 列"""
    cols = set(r[1] for r in conn.execute("PRAGMA table_info(groups)").fetchall())
    if "min_mid" not in cols:
        conn.execute("ALTER TABLE groups ADD COLUMN min_mid TEXT DEFAULT ''")
    if "max_mid" not in cols:
        conn.execute("ALTER TABLE groups ADD COLUMN max_mid TEXT DEFAULT ''")
    conn.commit()


def _ensure_media_columns(conn):
    """为已有 media_files 表补 attempts 列（下载失败后的重试计数）"""
    cols = set(r[1] for r in conn.execute("PRAGMA table_info(media_files)").fetchall())
    if "attempts" not in cols:
        conn.execute("ALTER TABLE media_files ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0")
        conn.commit()


# 链接类消息的首个可解析 URL：优先长链，其次卡片内 url/target_url，最后短链。
# 搜索按域名筛/下拉候选直接查 link_host 列，避免每次去扫几十 KB 的 url_objects。
_LINK_URL = """coalesce(
    json_extract({t}.url_objects,'$[0].info.url_long'),
    json_extract({t}.url_objects,'$[0].object.object.url'),
    json_extract({t}.url_objects,'$[0].object.object.target_url'),
    json_extract({t}.url_objects,'$[0].url_ori'))"""


def _host_expr(table: str = "messages") -> str:
    """SQL：从 {table}.url_objects 取域名（小写、去 www.）。"""
    u = _LINK_URL.format(t=table)
    raw = f"""CASE WHEN {u} LIKE 'http%' AND instr({u},'://')>0 THEN
        CASE WHEN instr(substr({u},instr({u},'://')+3),'/')>0
             THEN substr(substr({u},instr({u},'://')+3),1,
                         instr(substr({u},instr({u},'://')+3),'/')-1)
             ELSE substr({u},instr({u},'://')+3) END
        ELSE '' END"""
    # 先算一次 h，再统一小写/去 www.（避免把整段 json_extract 重复四遍）
    return ("""SELECT CASE WHEN lower(h) LIKE 'www.%' THEN substr(lower(h),5)
                           ELSE lower(h) END
               FROM (SELECT """ + raw + " AS h)")


def _ensure_link_host(conn):
    """补 link_host 列 + 插入触发器 + 域名索引；老库历史数据后台回填。

    列只增不改；触发器在每次写入链接类消息时算一次域名（一天几百条，成本可忽略）。
    部分索引只包含有域名的行，用于加快按域名筛选。
    """
    cols = set(r[1] for r in conn.execute("PRAGMA table_info(messages)").fetchall())
    added = "link_host" not in cols
    if added:
        conn.execute("ALTER TABLE messages ADD COLUMN link_host TEXT DEFAULT ''")
        conn.commit()
    conn.executescript(f"""
        CREATE TRIGGER IF NOT EXISTS msg_ai_linkhost AFTER INSERT ON messages
        WHEN new.url_objects NOT IN ('','[]','{{}}') AND json_valid(new.url_objects) BEGIN
            UPDATE messages SET link_host = ({_host_expr('new')}) WHERE id = new.id;
        END;
        CREATE INDEX IF NOT EXISTS idx_msg_link_host ON messages(gid, link_host, created_at)
            WHERE link_host != '';
    """)
    conn.commit()
    if added or get_config("link_host_backfilled", "") != "1":
        threading.Thread(target=_backfill_link_hosts, name="link-host",
                         daemon=True).start()


def _ensure_search_indexes(conn):
    """补建低命中筛选用的部分/覆盖索引（旧库首次启动各几秒，建好即毫秒级）。

    * idx_msg_attitude：用部分索引筛出有表态的行，减少 raw_json 全表扫描；
    * idx_msg_kind_*_text：图片/文件/链接 + 关键词时在索引里直接做 LIKE；
    老库缺 attitude_data 列时跳过该索引（搜索会退化为全表扫描，不影响功能）。
    """
    cols = {r[1] for r in conn.execute("PRAGMA table_info(messages)")}
    stmts = []
    if "attitude_data" in cols:
        stmts.append(("idx_msg_attitude",
                      """CREATE INDEX idx_msg_attitude ON messages(gid, created_at)
                         WHERE ((attitude_data LIKE '%_wcd_live_attitude%'
                                 AND attitude_data NOT LIKE '%"attitudes": []%')
                             OR (attitude_data NOT LIKE '%_wcd_live_attitude%'
                                 AND (attitude_data NOT IN ('','{}')
                                      OR raw_json LIKE '%"attitudes": [{%')))"""))
    stmts += [
        ("idx_msg_kind_image_text",
         "CREATE INDEX idx_msg_kind_image_text ON messages(gid, created_at, text) "
         "WHERE media_type=1"),
        ("idx_msg_kind_file_text",
         "CREATE INDEX idx_msg_kind_file_text ON messages(gid, created_at, text) "
         "WHERE media_type=5"),
        ("idx_msg_kind_link_text",
         """CREATE INDEX idx_msg_kind_link_text ON messages(gid, created_at, text)
            WHERE (media_type IN (11,13,14)
                   AND (media_type IN (11,14)
                        OR (url_objects NOT LIKE '%"object_type": "video"%'
                            AND TRIM(url_objects) NOT IN ('','[]','{}')
                            AND raw_json NOT LIKE '%"is_redenvelope": 1%'))
                   AND msg_type=321)"""),
    ]
    for name, sql in stmts:
        try:
            if conn.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?",
                            (name,)).fetchone():
                continue
            t = time.time()
            conn.execute(sql)
            conn.commit()
            log.info("搜索索引 %s 已建立（%.1fs）", name, time.time() - t)
        except sqlite3.OperationalError as e:
            log.warning("搜索索引 %s 建立失败（搜索会自动退化为无提示，功能不受影响）: %s",
                        name, e)


def _backfill_link_hosts():
    """把历史链接消息的域名补进 link_host（分批提交，避免长时间占写锁）。"""
    try:
        conn = get_conn()
        conn.execute("PRAGMA busy_timeout=30000")
        ids = [r[0] for r in conn.execute(
            "SELECT id FROM messages WHERE link_host='' "
            "AND url_objects NOT IN ('','[]','{}') AND json_valid(url_objects)")]
        if not ids:
            set_config("link_host_backfilled", "1")
            return
        expr = _host_expr("messages")
        done = 0
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            marks = ",".join("?" * len(chunk))
            conn.execute(f"UPDATE messages SET link_host = ({expr}) "
                         f"WHERE id IN ({marks})", chunk)
            conn.commit()
            done += len(chunk)
        set_config("link_host_backfilled", "1")
        log.info("link_host 回填完成：%d 条", done)
    except Exception as e:
        log.warning("link_host 回填失败（搜索的域名筛选暂不完整）: %s", e)


def init_db():
    conn = get_conn()

    # 旧库升级：link_host 索引原来只有 (gid, link_host)，补上 created_at 才能
    # 让平台/域名筛选按时间顺序直接取（不然要整段排序或退化成全表 LIKE）。
    try:
        row = conn.execute("SELECT sql FROM sqlite_master WHERE type='index' "
                           "AND name='idx_msg_link_host'").fetchone()
        if row and "created_at" not in (row[0] or ""):
            conn.execute("DROP INDEX idx_msg_link_host")
            conn.commit()
            log.info("升级 idx_msg_link_host：补 created_at 列")
    except sqlite3.OperationalError:
        pass

    conn.executescript(f"""
        -- ── 配置表（key-value 存储，如 cookie）─────────────
        CREATE TABLE IF NOT EXISTS config (
            key        TEXT PRIMARY KEY,
            value      TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL DEFAULT 0
        );

        -- ── 群聊列表 ─────────────────────────────────────
        CREATE TABLE IF NOT EXISTS groups (
            gid            INTEGER PRIMARY KEY,
            name           TEXT NOT NULL DEFAULT '',
            avatar         TEXT DEFAULT '',
            round_avatar   TEXT DEFAULT '',
            member_count   INTEGER DEFAULT 0,
            max_member     INTEGER DEFAULT 0,
            owner_id       INTEGER DEFAULT 0,
            admins         TEXT DEFAULT '[]',
            summary        TEXT DEFAULT '',
            group_type     INTEGER DEFAULT 0,
            super_group_type INTEGER DEFAULT 0,
            status         INTEGER DEFAULT 0,
            validate_type  INTEGER DEFAULT 0,
            raw_json       TEXT DEFAULT '',
            created_at     INTEGER DEFAULT 0,   -- ms
            updated_at     INTEGER DEFAULT 0,
            min_mid        TEXT DEFAULT '',      -- 已存的最旧消息 mid
            max_mid        TEXT DEFAULT ''       -- 已存的最新消息 mid
        );

        -- ── 消息表 ───────────────────────────────────────
        CREATE TABLE IF NOT EXISTS messages (
            id               INTEGER PRIMARY KEY AUTOINCREMENT,
            mid              TEXT NOT NULL UNIQUE,
            gid              INTEGER NOT NULL,

            -- 类型
            msg_type         INTEGER NOT NULL DEFAULT 321,
            msg_type_name    TEXT NOT NULL DEFAULT '',
            media_type       INTEGER DEFAULT 0,

            -- 发送者
            sender_id        INTEGER NOT NULL DEFAULT 0,
            sender_name      TEXT DEFAULT '',

            -- 文本内容
            text             TEXT DEFAULT '',

            -- 文件
            fid              TEXT DEFAULT '',      -- fids[0] 文件 ID
            media_orig_url   TEXT DEFAULT '',      -- 文件原始 URL
            media_local_path TEXT DEFAULT '',      -- 下载后的本地路径
            link_host        TEXT DEFAULT '',      -- 链接类消息的首个 URL 域名（搜索按域名筛）

            -- 结构化数据
            url_objects      TEXT DEFAULT '',      -- JSON: 卡片分享链接
            pic_infos        TEXT DEFAULT '',      -- JSON: 小程序图片
            template         TEXT DEFAULT '',      -- 系统消息模板文本
            template_data    TEXT DEFAULT '{{}}',  -- JSON: 模板变量
            recall_mids      TEXT DEFAULT '[]',    -- JSON: 被撤回的消息ID列表
            recall_by        TEXT DEFAULT '',      -- 撤回者
            attitude_data    TEXT DEFAULT '{{}}',  -- JSON: 点赞数据

            -- 元信息
            faith_status     INTEGER DEFAULT 0,
            faith_icon       TEXT DEFAULT '',
            group_name       TEXT DEFAULT '',
            annotations      TEXT DEFAULT '{{}}',  -- JSON

            -- 时间
            created_at       INTEGER NOT NULL,     -- 消息时间(ms)
            saved_at         INTEGER NOT NULL,     -- 入库时间(ms)

            -- 原始数据
            raw_json         TEXT DEFAULT ''
        );

        -- ── 已下载媒体文件 ───────────────────────────────
        CREATE TABLE IF NOT EXISTS media_files (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            fid             TEXT NOT NULL,
            gid             INTEGER DEFAULT 0,
            mid             TEXT DEFAULT '',
            media_type      INTEGER DEFAULT 0,
            orig_url        TEXT DEFAULT '',
            local_path      TEXT DEFAULT '',
            file_size       INTEGER DEFAULT 0,
            width           INTEGER DEFAULT 0,
            height          INTEGER DEFAULT 0,
            md5             TEXT DEFAULT '',
            status          TEXT DEFAULT 'pending',  -- pending/done/failed
            downloaded_at   INTEGER DEFAULT 0,
            created_at      INTEGER NOT NULL,
            UNIQUE(fid)
        );

        -- 索引
        CREATE INDEX IF NOT EXISTS idx_msg_gid   ON messages(gid);
        CREATE INDEX IF NOT EXISTS idx_msg_gid_ctime ON messages(gid, created_at);
        CREATE INDEX IF NOT EXISTS idx_msg_mtype ON messages(msg_type);
        CREATE INDEX IF NOT EXISTS idx_msg_ctime ON messages(created_at);
        CREATE INDEX IF NOT EXISTS idx_msg_mid   ON messages(mid);
        CREATE INDEX IF NOT EXISTS idx_msg_fid   ON messages(fid);
        -- 搜索覆盖索引：子串 LIKE 逐行比时只读索引页（text 在内），不回主表读 raw_json。
        -- 有命中的查询提前停；极低命中需要扫完索引（耗时随数据量近似线性增长）。
        -- sender_id 放在末尾：按成员筛选时也不必回主表。
        CREATE INDEX IF NOT EXISTS idx_msg_search ON messages(gid, created_at, id, text, sender_id);
        -- 类型筛选（图片/视频/文件/红包…）走 (gid, media_type, created_at)：
        -- 没有它时按类型筛要先扫全群再丢行，百万行的群要几百毫秒。
        CREATE INDEX IF NOT EXISTS idx_msg_gid_mtype_ctime ON messages(gid, media_type, created_at);
        -- 按消息类型筛（微博分享/撤回/系统通知）走 (gid, msg_type, created_at)
        CREATE INDEX IF NOT EXISTS idx_msg_gid_stype_ctime ON messages(gid, msg_type, created_at);
        -- 按发送者筛（成员/系统助手）：没有它时要从最新顺扫整个群直到凑够 50 条
        CREATE INDEX IF NOT EXISTS idx_msg_gid_sender_ctime ON messages(gid, sender_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_mf_fid    ON media_files(fid);
        CREATE INDEX IF NOT EXISTS idx_mf_status ON media_files(status);

        -- FTS5 全文搜索
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
            text, sender_name, group_name,
            content='messages', content_rowid='id'
        );

        -- 触发器自动同步 FTS
        CREATE TRIGGER IF NOT EXISTS msg_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, text, sender_name, group_name)
            VALUES (new.id, new.text, new.sender_name, new.group_name);
        END;

        CREATE TRIGGER IF NOT EXISTS msg_ad AFTER DELETE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, text, sender_name, group_name)
            VALUES ('delete', old.id, old.text, old.sender_name, old.group_name);
        END;

        -- 只同步真正影响全文的列。msg_ai_linkhost 补 link_host 时也会触发 UPDATE，
        -- 如果这里写成通用 AFTER UPDATE，会在 msg_ai 的 FTS 插入还没完成时先 delete/insert，
        -- 触发 "database disk image is malformed" 并回滚整条消息。
        -- 旧库已经存在同名通用触发器：必须先 DROP，CREATE IF NOT EXISTS 不会替换旧定义。
        DROP TRIGGER IF EXISTS msg_au;
        CREATE TRIGGER msg_au AFTER UPDATE OF text, sender_name, group_name ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, text, sender_name, group_name)
            VALUES ('delete', old.id, old.text, old.sender_name, old.group_name);
            INSERT INTO messages_fts(rowid, text, sender_name, group_name)
            VALUES (new.id, new.text, new.sender_name, new.group_name);
        END;

        -- 发送者汇总（群 × 人）：成员下拉直接查这张表，不必每次对 messages 全表 GROUP BY。
        -- 大群全表聚合可能是秒级，查汇总表则是毫秒级。
        CREATE TABLE IF NOT EXISTS group_senders (
            gid       INTEGER NOT NULL,
            sender_id INTEGER NOT NULL,
            name      TEXT DEFAULT '',
            cnt       INTEGER DEFAULT 0,
            last_ts   INTEGER DEFAULT 0,
            PRIMARY KEY (gid, sender_id)
        );
        CREATE INDEX IF NOT EXISTS idx_gs_gid_last ON group_senders(gid, last_ts DESC);

        -- 新消息入库时自动累加（INSERT OR IGNORE 跳过重复时不会触发，正好避免重复计数）
        CREATE TRIGGER IF NOT EXISTS msg_ai_senders AFTER INSERT ON messages BEGIN
            INSERT INTO group_senders(gid, sender_id, name, cnt, last_ts)
            SELECT new.gid, new.sender_id, new.sender_name, 1, new.created_at
            WHERE new.sender_id != 0
            ON CONFLICT(gid, sender_id) DO UPDATE SET
                cnt = group_senders.cnt + 1,
                name = CASE WHEN excluded.last_ts >= group_senders.last_ts
                            THEN excluded.name ELSE group_senders.name END,
                last_ts = MAX(group_senders.last_ts, excluded.last_ts);
        END;

        -- 活跃度汇总（群 × 本地日 × 小时）：统计面板的「24 小时分布 / 近 30 天」
        -- 原来要对百万行 messages 扫两遍（5 秒级），查这张表是毫秒级。
        -- day 用东八区本地日序号（unix 秒 / 86400），与 store.stats 的历史口径一致。
        CREATE TABLE IF NOT EXISTS group_activity (
            gid   INTEGER NOT NULL,
            day   INTEGER NOT NULL,
            hour  INTEGER NOT NULL,
            cnt   INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (gid, day, hour)
        );
        CREATE INDEX IF NOT EXISTS idx_ga_gid_day ON group_activity(gid, day);

        -- 新消息入库时自动累加（同样靠 INSERT OR IGNORE 去重避免重复计数）
        CREATE TRIGGER IF NOT EXISTS msg_ai_activity AFTER INSERT ON messages BEGIN
            INSERT INTO group_activity(gid, day, hour, cnt)
            VALUES (new.gid,
                    CAST((new.created_at / 1000 + 28800) / 86400 AS INTEGER),
                    CAST(((new.created_at / 1000 + 28800) % 86400) / 3600 AS INTEGER),
                    1)
            ON CONFLICT(gid, day, hour) DO UPDATE SET cnt = group_activity.cnt + 1;
        END;
    """)
    conn.commit()

    # 补 mid 范围列（表已创建后再 ALTER）
    _ensure_group_mid_columns(conn)
    # 媒体下载重试计数（旧库缺列时补上，纯增量、不破坏既有数据）
    _ensure_media_columns(conn)
    # 文件消息的占位文本 → 真实文件名（按文件名搜索要用）
    _backfill_file_names(conn)
    # 链接域名列（旧库补列 + 触发器/索引；历史数据后台回填）
    _ensure_link_host(conn)
    # 低命中筛选的部分/覆盖索引（表态、图片/文件/链接 + 关键词）
    _ensure_search_indexes(conn)
    # 汇总表首次建立后回填历史（按群判断，只补还没数据的群）
    _backfill_group_senders(conn)
    # 活跃度汇总同样只补「还没有任何记录」的群（一次性，正常启动 0 开销）
    _backfill_group_activity(conn)
    # 旧库/导入库可能没有 FTS 索引（触发器只对之后插入的行生效）→ 后台重建
    _ensure_fts_index()


def _ensure_fts_index():
    """messages 有历史但 messages_fts 为空 → 后台重建一次。

    触发器只对建好之后插入的行生效，旧库/导入库的 FTS 可能整张缺失或只有很
    少内容；共用同一个数据库的抓取端/其他消费者会因此查不到旧消息
    （本工具自己的搜索走 LIKE，不依赖 FTS）。重建放在后台线程里，避免
    大库级别可能阻塞启动。
    """
    try:
        conn = get_conn()
        # 用 LIMIT 1 判断“索引是不是整张空的”：健康库上几乎零成本；
        # 不要一上来 COUNT(*)：大库的 FTS 计数可能明显变慢。
        if conn.execute("SELECT 1 FROM messages_fts LIMIT 1").fetchone():
            return
        n_msg = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        if not n_msg:
            return
        n_fts = 0
    except Exception as e:
        log.warning("fts check: %s", e)
        return

    def _run():
        try:
            c = get_conn()
            log.info("messages_fts 只有 %d 条（messages %d 条），开始重建全文索引…",
                     n_fts, n_msg)
            c.execute("INSERT INTO messages_fts(messages_fts) VALUES('rebuild')")
            c.commit()
            log.info("messages_fts 重建完成")
        except Exception as e:
            log.warning("messages_fts 重建失败: %s", e)

    threading.Thread(target=_run, name="fts-rebuild", daemon=True).start()


def _backfill_group_senders(conn):
    """为「汇总表里还没有任何记录的群」从 messages 汇总一次。

    幂等：已经有记录的群直接跳过（它的数据由插入触发器持续维护），
    所以正常启动是 0 开销；只有新建汇总表后的第一次、或新拉的群才真正计算。
    """
    try:
        pending = conn.execute(
            "SELECT DISTINCT gid FROM messages WHERE sender_id != 0 "
            "AND gid NOT IN (SELECT DISTINCT gid FROM group_senders)"
        ).fetchall()
        if not pending:
            return
        gids = [r[0] for r in pending]
        for gid in gids:
            conn.execute("""
                INSERT INTO group_senders(gid, sender_id, name, cnt, last_ts)
                SELECT gid, sender_id, MAX(sender_name), COUNT(*), MAX(created_at)
                FROM messages
                WHERE gid=? AND sender_id != 0
                GROUP BY sender_id
                ON CONFLICT(gid, sender_id) DO NOTHING
            """, (gid,))
        conn.commit()
        log.info("group_senders 回填完成：%d 个群", len(gids))
    except Exception as e:
        log.warning("group_senders 回填失败: %s", e)


def _backfill_group_activity(conn):
    """为「活跃度汇总表里还没有任何记录的群」从 messages 汇总一次。

    与 group_senders 回填同一套幂等口径：已有记录的群直接跳过。
    触发器只对之后插入的行生效，老库不显式回填的话统计面板会拿到空数据
    （且分组查询不会报错，属于静默失败）。
    """
    try:
        pending = conn.execute(
            "SELECT DISTINCT gid FROM messages "
            "WHERE gid NOT IN (SELECT DISTINCT gid FROM group_activity)"
        ).fetchall()
        if not pending:
            return
        gids = [r[0] for r in pending]
        for gid in gids:
            conn.execute("""
                INSERT INTO group_activity(gid, day, hour, cnt)
                SELECT gid,
                       CAST((created_at / 1000 + 28800) / 86400 AS INTEGER) day,
                       CAST(((created_at / 1000 + 28800) % 86400) / 3600 AS INTEGER) hour,
                       COUNT(*)
                FROM messages WHERE gid=?
                GROUP BY day, hour
                ON CONFLICT(gid, day, hour) DO NOTHING
            """, (gid,))
        conn.commit()
        log.info("group_activity 回填完成：%d 个群", len(gids))
    except Exception as e:
        log.warning("group_activity 回填失败: %s", e)


# ── 配置读写 ──────────────────────────────────────────────


def get_config(key: str, default: str = "") -> str:
    conn = get_conn()
    row = conn.execute(
        "SELECT value FROM config WHERE key=?", (key,)
    ).fetchone()
    return row[0] if row else default


def set_config(key: str, value: str):
    conn = get_conn()
    now = int(time.time() * 1000)
    conn.execute("""
        INSERT INTO config (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    """, (key, value, now))
    conn.commit()


# ── cookie ────────────────────────────────────────────────


def get_cookie() -> str:
    return get_config("weibo_cookie", "")


def set_cookie(cookie: str):
    set_config("weibo_cookie", cookie)


def get_skip_gids() -> set[int]:
    """从 config 表读取跳过爬取的群 GID 集合"""
    raw = get_config("skip_gids", "")
    if not raw:
        return set()
    return {int(x) for x in raw.split(",") if x.strip()}


def set_skip_gids(gids: set[int]):
    """将跳过爬取的群 GID 集合写入 config 表"""
    value = ",".join(str(g) for g in sorted(gids))
    set_config("skip_gids", value)


def add_skip_gid(gid: int):
    """添加一个 GID 到跳过列表"""
    gids = get_skip_gids()
    gids.add(gid)
    set_skip_gids(gids)


def remove_skip_gid(gid: int):
    """从跳过列表移除一个 GID"""
    gids = get_skip_gids()
    gids.discard(gid)
    set_skip_gids(gids)


def get_image_whitelist() -> set[int]:
    """从 config 表读取图片白名单用户 ID 集合（空集合=全部下载）"""
    raw = get_config("image_whitelist", "")
    if not raw:
        return set()
    return {int(x) for x in raw.split(",") if x.strip()}


def set_image_whitelist(uids: set[int]):
    """将图片白名单用户 ID 集合写入 config 表"""
    value = ",".join(str(u) for u in sorted(uids))
    set_config("image_whitelist", value)


def add_image_whitelist_user(uid: int):
    """添加一个用户到图片白名单"""
    uids = get_image_whitelist()
    uids.add(uid)
    set_image_whitelist(uids)


def remove_image_whitelist_user(uid: int):
    """从图片白名单移除一个用户"""
    uids = get_image_whitelist()
    uids.discard(uid)
    set_image_whitelist(uids)


# ── 写入 ──────────────────────────────────────────────────


def save_groups(groups: list[dict]) -> int:
    """批量写入/更新群信息，返回处理条数"""
    conn = get_conn()
    now = int(time.time() * 1000)
    count = 0
    for g in groups:
        conn.execute("""
            INSERT INTO groups
                (gid, name, avatar, round_avatar, member_count, max_member,
                 owner_id, admins, summary, group_type, super_group_type,
                 status, validate_type, raw_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(gid) DO UPDATE SET
                name=excluded.name,
                avatar=COALESCE(excluded.avatar, groups.avatar),
                round_avatar=COALESCE(excluded.round_avatar, groups.round_avatar),
                member_count=COALESCE(excluded.member_count, groups.member_count),
                max_member=COALESCE(excluded.max_member, groups.max_member),
                owner_id=COALESCE(excluded.owner_id, groups.owner_id),
                admins=COALESCE(excluded.admins, groups.admins),
                summary=COALESCE(excluded.summary, groups.summary),
                group_type=COALESCE(excluded.group_type, groups.group_type),
                super_group_type=COALESCE(excluded.super_group_type, groups.super_group_type),
                status=COALESCE(excluded.status, groups.status),
                updated_at=excluded.updated_at
        """, (
            g.get("gid", 0),
            g.get("name", ""),
            g.get("avatar", ""),
            g.get("round_avatar", ""),
            g.get("member_count", 0),
            g.get("max_member", 0),
            g.get("owner_id", 0),
            json.dumps(g.get("admins", []), ensure_ascii=False),
            g.get("summary", ""),
            g.get("group_type", 0),
            g.get("super_group_type", 0),
            g.get("status", 0),
            g.get("validate_type", 0),
            g.get("raw_json", ""),
            now,
            now,
        ))
        count += 1
    conn.commit()
    return count


def _update_group_mid(conn, gid: int, mid: str):
    """更新群的 min_mid / max_mid 范围"""
    conn.execute("""
        UPDATE groups SET
            min_mid = CASE
                WHEN min_mid = '' OR min_mid > ? THEN ?
                ELSE min_mid
            END,
            max_mid = CASE
                WHEN max_mid = '' OR max_mid < ? THEN ?
                ELSE max_mid
            END
        WHERE gid = ?
    """, (mid, mid, mid, mid, gid))


def save_message(msg: dict) -> bool:
    """保存一条消息。

    返回 True = 新写入，False = 已存在（正常去重，INSERT OR IGNORE 未生效）。
    写库异常不再返回 False，而是抛 DBWriteError —— 「写失败」和「重复」
    在上层看起来必须不一样，否则同步会把失败当成功。
    """
    # An already active transaction must finish on its original connection.
    conn = getattr(_local, "conn", None)
    if _native is not None and _DB_PATH and not (conn and conn.in_transaction):
        try:
            if conn is not None and conn.execute("PRAGMA query_only").fetchone()[0]:
                raise sqlite3.OperationalError("attempt to write a readonly database")
            if getattr(_local, "writer_path", None) != _DB_PATH:
                _local.writer = _native.Writer(_DB_PATH)
                _local.writer_path = _DB_PATH
            return _local.writer.save(json.dumps(msg, ensure_ascii=False), int(time.time() * 1000))
        except Exception as exc:
            raise DBWriteError(f"save_message(mid={msg.get('mid')}): {exc}") from exc
    conn = get_conn()
    try:
        cursor = conn.execute("""
            INSERT OR IGNORE INTO messages
                (mid, gid, msg_type, msg_type_name, media_type,
                 sender_id, sender_name, text,
                 fid, media_orig_url, media_local_path,
                 url_objects, pic_infos,
                 template, template_data,
                 recall_mids, recall_by,
                 attitude_data,
                 faith_status, faith_icon, group_name, annotations,
                 created_at, saved_at, raw_json)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            msg["mid"],
            msg.get("gid", 0),
            msg.get("msg_type", 321),
            msg.get("msg_type_name", ""),
            msg.get("media_type", 0),
            msg.get("sender_id", 0),
            msg.get("sender_name", ""),
            msg.get("text", ""),
            msg.get("fid", ""),
            msg.get("media_orig_url", ""),
            msg.get("media_local_path", ""),
            msg.get("url_objects", ""),
            msg.get("pic_infos", ""),
            msg.get("template", ""),
            msg.get("template_data", "{}"),
            msg.get("recall_mids", "[]"),
            msg.get("recall_by", ""),
            msg.get("attitude_data", "{}"),
            msg.get("faith_status", 0),
            msg.get("faith_icon", ""),
            msg.get("group_name", ""),
            msg.get("annotations", "{}"),
            int(msg.get("created_at", 0)),
            int(time.time() * 1000),
            msg.get("raw_json", ""),
        ))
        conn.commit()
    except Exception as e:
        try:
            conn.rollback()
        except Exception:
            pass
        log.warning("save_message error mid=%s: %s", msg.get("mid"), e)
        raise DBWriteError(f"save_message(mid={msg.get('mid')}): {e}") from e
    return cursor.rowcount > 0


def refresh_group_range(gid: int):
    """爬取完成后刷新群的 min_mid/max_mid 范围（从 messages 表实际数据计算）"""
    conn = get_conn()
    row = conn.execute(
        "SELECT MIN(mid), MAX(mid) FROM messages WHERE gid=?", (gid,)
    ).fetchone()
    if row and row[0]:
        conn.execute("""
            UPDATE groups SET min_mid=?, max_mid=? WHERE gid=?
        """, (row[0], row[1], gid))
        conn.commit()


def save_media_file(fid: str, gid: int = 0, mid: str = "",
                    media_type: int = 0, orig_url: str = "") -> bool:
    conn = get_conn()
    now = int(time.time() * 1000)
    try:
        conn.execute("""
            INSERT OR IGNORE INTO media_files
                (fid, gid, mid, media_type, orig_url, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """, (fid, gid, mid, media_type, orig_url, "pending", now))
        conn.commit()
        return True
    except Exception as e:
        log.debug("save_media_file error: %s", e)
        return False


def update_media_file(fid: str, **kwargs):
    conn = get_conn()
    sets = []
    vals = []
    for k, v in kwargs.items():
        if k in ("local_path", "file_size", "width", "height", "md5", "status", "downloaded_at"):
            sets.append(f"{k}=?")
            vals.append(v)
    if sets:
        vals.append(fid)
        conn.execute(f"UPDATE media_files SET {', '.join(sets)} WHERE fid=?", vals)
        conn.commit()


def update_media_status(fid: str, status: str, local_path: str = "",
                        file_size: int = 0, md5: str = ""):
    now = int(time.time() * 1000)
    update_media_file(fid, status=status, local_path=local_path,
                      file_size=file_size, md5=md5, downloaded_at=now)


def update_message_media_local_path(mid: str, local_path: str):
    """下载完成后回填本地路径；文件名占位的消息顺手把文本改成真实文件名。

    文件消息的 text 有时是「文件消息 / 分享文件」这种占位符，真实文件名只在
    落盘路径里（原名 + `.<fid>` 后缀）。不改文本的话，按文件名搜索会搜不到。
    """
    conn = get_conn()
    name = _file_name_from_path(local_path)
    row = conn.execute("SELECT text, media_type FROM messages WHERE mid=?",
                       (mid,)).fetchone()
    if row and int(row[1] or 0) == 5 and name and _is_generic_file_text(row[0]):
        conn.execute("UPDATE messages SET media_local_path=?, text=? WHERE mid=?",
                     (local_path, name, mid))
    else:
        conn.execute("UPDATE messages SET media_local_path=? WHERE mid=?", (local_path, mid))
    conn.commit()


_GENERIC_FILE_TEXT = {"", "文件消息", "分享文件", "文件", "群文件", "下载文件", "未命名文件", "[文件]"}
_FID_TAIL_RE = re.compile(r"\.\d{10,}(?=\.[^.]+$)")


def _is_generic_file_text(text: str) -> bool:
    return (text or "").strip() in _GENERIC_FILE_TEXT


def _file_name_from_path(path: str) -> str:
    """落盘名 → 可展示/可搜索的文件名（去掉目录、`+` 和 `.<fid>` 尾巴）。"""
    name = Path(str(path or "").replace("\\", "/")).name.replace("+", " ")
    name = re.sub(r"\s+", " ", name).strip()
    name = _FID_TAIL_RE.sub("", name)
    return name if re.search(r"\.[A-Za-z0-9]{1,8}$", name) else ""


def _backfill_file_names(conn):
    """老库里「占位文本 + 已下载」的文件消息，用落盘名补成真实文件名。

    幂等、只扫 media_type=5 的几百行；补完后这些文件才能按文件名被搜索到。
    """
    try:
        rows = conn.execute(
            """SELECT id, text, media_local_path FROM messages
               WHERE media_type=5 AND media_local_path!=''
                 AND (text='' OR text IN ('文件消息','分享文件','文件','群文件','下载文件','未命名文件','[文件]'))"""
        ).fetchall()
        n = 0
        for r in rows:
            name = _file_name_from_path(r[2])
            if name:
                conn.execute("UPDATE messages SET text=? WHERE id=?", (name, r[0]))
                n += 1
        if n:
            conn.commit()
            log.info("文件消息文本回填文件名：%d 条", n)
    except Exception as e:
        log.warning("文件名回填失败: %s", e)


def set_group_last_fetch(gid: int):
    conn = get_conn()
    now = int(time.time())
    conn.execute("UPDATE groups SET updated_at=? WHERE gid=?", (now * 1000, gid))
    conn.commit()


# ── 读取 ──────────────────────────────────────────────────


def get_group_list() -> list[dict]:
    conn = get_conn()
    rows = conn.execute("SELECT * FROM groups ORDER BY name").fetchall()
    return [dict(r) for r in rows]


def get_group_mids(gid: int) -> set[str]:
    """获取群已存储的全部 mid"""
    conn = get_conn()
    rows = conn.execute("SELECT mid FROM messages WHERE gid=?", (gid,)).fetchall()
    return {r[0] for r in rows}


def get_latest_mid(gid: int) -> str | None:
    conn = get_conn()
    row = conn.execute(
        "SELECT mid FROM messages WHERE gid=? ORDER BY created_at DESC LIMIT 1",
        (gid,),
    ).fetchone()
    return row[0] if row else None


def get_group_mid_range(gid: int) -> tuple[str | None, str | None]:
    """获取群的 mid 范围 (min_mid, max_mid)"""
    conn = get_conn()
    row = conn.execute(
        "SELECT min_mid, max_mid FROM groups WHERE gid=?", (gid,)
    ).fetchone()
    if row and row[0]:
        return (row[0], row[1])
    return (None, None)


def get_pending_media(limit: int = 20, max_attempts: int = 3) -> list[dict]:
    """取待下载媒体。

    失败过的条目保持 pending 并累加 attempts（可重试），累计到 max_attempts 才在
    media.download_pending 里标 failed —— 断线/超时导致的失败不会再永久卡死某个文件。
    """
    conn = get_conn()
    rows = conn.execute(
        "SELECT * FROM media_files WHERE status='pending' "
        "AND COALESCE(attempts,0) < ? ORDER BY COALESCE(attempts,0), id LIMIT ?",
        (int(max_attempts), int(limit)),
    ).fetchall()
    return [dict(r) for r in rows]


def bump_media_attempt(fid: str) -> int:
    """记录一次下载尝试，返回累计次数"""
    conn = get_conn()
    conn.execute(
        "UPDATE media_files SET attempts = COALESCE(attempts,0) + 1 WHERE fid=?",
        (fid,))
    conn.commit()
    row = conn.execute("SELECT attempts FROM media_files WHERE fid=?", (fid,)).fetchone()
    return int(row[0]) if row else 0


def get_stats() -> dict:
    conn = get_conn()
    msgs = conn.execute("SELECT COUNT(*) FROM messages").fetchone()[0]
    groups = conn.execute("SELECT COUNT(DISTINCT gid) FROM messages").fetchone()[0]
    groups_total = conn.execute("SELECT COUNT(*) FROM groups").fetchone()[0]
    media_done = conn.execute("SELECT COUNT(*) FROM media_files WHERE status='done'").fetchone()[0]
    media_pending = conn.execute("SELECT COUNT(*) FROM media_files WHERE status='pending'").fetchone()[0]
    media_failed = conn.execute("SELECT COUNT(*) FROM media_files WHERE status='failed'").fetchone()[0]
    return {
        "messages": msgs,
        "groups_with_msgs": groups,
        "groups_total": groups_total,
        "media_done": media_done,
        "media_pending": media_pending,
        "media_failed": media_failed,
    }
