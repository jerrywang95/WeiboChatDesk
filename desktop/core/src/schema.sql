CREATE TABLE IF NOT EXISTS config (
            key        TEXT PRIMARY KEY,
            value      TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL DEFAULT 0
        );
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
            template_data    TEXT DEFAULT '{}',  -- JSON: 模板变量
            recall_mids      TEXT DEFAULT '[]',    -- JSON: 被撤回的消息ID列表
            recall_by        TEXT DEFAULT '',      -- 撤回者
            attitude_data    TEXT DEFAULT '{}',  -- JSON: 点赞数据

            -- 元信息
            faith_status     INTEGER DEFAULT 0,
            faith_icon       TEXT DEFAULT '',
            group_name       TEXT DEFAULT '',
            annotations      TEXT DEFAULT '{}',  -- JSON

            -- 时间
            created_at       INTEGER NOT NULL,     -- 消息时间(ms)
            saved_at         INTEGER NOT NULL,     -- 入库时间(ms)

            -- 1 = 仅由「获取全部历史消息」补录（不计入本机未读；实时/增量再收到同一条时清 0）
            history_only     INTEGER NOT NULL DEFAULT 0,

            -- 原始数据
            raw_json         TEXT DEFAULT ''
        );
CREATE TABLE IF NOT EXISTS assets (
            path        TEXT PRIMARY KEY,          -- 相对账号根目录，如 media/101/ab….jpg / cache/native/<key>
            sha256      TEXT NOT NULL DEFAULT '',
            size        INTEGER NOT NULL DEFAULT 0,
            role        TEXT NOT NULL DEFAULT '',  -- archive | derived | temp | unknown
            kind        TEXT NOT NULL DEFAULT '',  -- image | video | audio | file | favorite | copy | transcode | thumb | other
            dev         INTEGER NOT NULL DEFAULT 0,
            ino         INTEGER NOT NULL DEFAULT 0,
            links       INTEGER NOT NULL DEFAULT 0,
            mtime       INTEGER NOT NULL DEFAULT 0,
            state       TEXT NOT NULL DEFAULT 'ok', -- ok | missing | changed | corrupt
            checked_at  INTEGER NOT NULL DEFAULT 0
        );
-- 清理缓存副本前登记的「同 key 内容别名」：key(缓存键) → 归档原件（离线读同一 URL 时切过去）
CREATE TABLE IF NOT EXISTS asset_aliases (
    key        TEXT PRIMARY KEY,
    path       TEXT NOT NULL,
    mime       TEXT NOT NULL DEFAULT '',
    sha256     TEXT NOT NULL DEFAULT '',
    size       INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0
);
-- oid 视频来源映射：oid → 画质 / cache_id / 实际源 URL（断网时定位本地缓存或内容别名）
CREATE TABLE IF NOT EXISTS video_sources (
    oid        TEXT NOT NULL,
    quality    TEXT NOT NULL DEFAULT '',
    cache_id   TEXT NOT NULL DEFAULT '',
    url        TEXT NOT NULL DEFAULT '',
    duration   REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (oid, quality)
);
CREATE TABLE IF NOT EXISTS asset_refs (
            path        TEXT NOT NULL,
            gid         INTEGER NOT NULL DEFAULT 0,
            mid         TEXT NOT NULL DEFAULT '',
            purpose     TEXT NOT NULL DEFAULT '',  -- message-image | message-file | voice | media-file | favorite | sticker
            remote_key  TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (path, gid, mid, purpose)
        );
CREATE TABLE IF NOT EXISTS storage_plans (
            id          TEXT PRIMARY KEY,
            created_at  INTEGER NOT NULL,
            fingerprint TEXT NOT NULL DEFAULT '',
            items       TEXT NOT NULL DEFAULT '[]',  -- [{path,size,ino,dev,links,mtime,sha256,kind}]
            bytes       INTEGER NOT NULL DEFAULT 0,
            status      TEXT NOT NULL DEFAULT 'active' -- active | done | expired
        );
CREATE TABLE IF NOT EXISTS history_tasks (
            id            TEXT PRIMARY KEY,
            gid           INTEGER NOT NULL,
            uid           INTEGER NOT NULL DEFAULT 0,
            mode          TEXT NOT NULL DEFAULT 'default',  -- default | messages
            state         TEXT NOT NULL DEFAULT 'queued',   -- queued|running|paused|stopped|waiting_net|waiting_rate|waiting_login|error|done
            boundary      TEXT NOT NULL DEFAULT '',         -- 固定上边界（首屏最新 mid）
            cursor        TEXT NOT NULL DEFAULT '',         -- 下一页 max_mid
            oldest_ts     INTEGER NOT NULL DEFAULT 0,       -- 本次翻到的最早消息时间
            newest_ts     INTEGER NOT NULL DEFAULT 0,
            expected_from INTEGER NOT NULL DEFAULT 0,       -- 预计最早时间 E（提示用，不作为截断条件）
            until_ts      INTEGER NOT NULL DEFAULT 0,       -- 可选范围：只取该时间及之后的消息（0=不限）
            max_msgs      INTEGER NOT NULL DEFAULT 0,       -- 可选范围：每群最多核对条数（0=不限）
            gen           INTEGER NOT NULL DEFAULT 0,       -- 指令代次：暂停/停止/继续/重扫 +1，旧请求响应作废
            pages         INTEGER NOT NULL DEFAULT 0,       -- 已提交页数
            seen          INTEGER NOT NULL DEFAULT 0,       -- 已核对不同有效消息数 = added + existing
            added         INTEGER NOT NULL DEFAULT 0,
            existing      INTEGER NOT NULL DEFAULT 0,
            confirm       INTEGER NOT NULL DEFAULT 0,       -- 连续空页次数（确认边界）
            attempts      INTEGER NOT NULL DEFAULT 0,       -- 连续失败次数（退避用）
            error         TEXT NOT NULL DEFAULT '',
            retry_at      INTEGER NOT NULL DEFAULT 0,
            created_at    INTEGER NOT NULL,
            updated_at    INTEGER NOT NULL
        );
CREATE INDEX IF NOT EXISTS idx_history_tasks_gid ON history_tasks(gid, created_at);
CREATE TABLE IF NOT EXISTS history_seen (
            task TEXT NOT NULL,
            mid  TEXT NOT NULL,
            PRIMARY KEY (task, mid)
        );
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
            created_at      INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
            UNIQUE(fid)
        );
CREATE INDEX IF NOT EXISTS idx_msg_gid   ON messages(gid);
CREATE INDEX IF NOT EXISTS idx_msg_gid_ctime ON messages(gid, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_mtype ON messages(msg_type);
CREATE INDEX IF NOT EXISTS idx_msg_ctime ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_msg_mid   ON messages(mid);
CREATE INDEX IF NOT EXISTS idx_msg_fid   ON messages(fid);
CREATE INDEX IF NOT EXISTS idx_msg_search ON messages(gid, created_at, id, text, sender_id);
CREATE INDEX IF NOT EXISTS idx_msg_gid_mtype_ctime ON messages(gid, media_type, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_gid_stype_ctime ON messages(gid, msg_type, created_at);
CREATE INDEX IF NOT EXISTS idx_msg_gid_sender_ctime ON messages(gid, sender_id, created_at);
CREATE INDEX IF NOT EXISTS idx_mf_fid    ON media_files(fid);
CREATE INDEX IF NOT EXISTS idx_mf_status ON media_files(status);
CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
            text, sender_name, group_name,
            content='messages', content_rowid='id'
        );
CREATE TRIGGER IF NOT EXISTS msg_ai AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, text, sender_name, group_name)
            VALUES (new.id, new.text, new.sender_name, new.group_name);
        END;
CREATE TRIGGER IF NOT EXISTS msg_ad AFTER DELETE ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, text, sender_name, group_name)
            VALUES ('delete', old.id, old.text, old.sender_name, old.group_name);
        END;
CREATE TRIGGER IF NOT EXISTS msg_au AFTER UPDATE OF text, sender_name, group_name ON messages BEGIN
            INSERT INTO messages_fts(messages_fts, rowid, text, sender_name, group_name)
            VALUES ('delete', old.id, old.text, old.sender_name, old.group_name);
            INSERT INTO messages_fts(rowid, text, sender_name, group_name)
            VALUES (new.id, new.text, new.sender_name, new.group_name);
        END;
CREATE TABLE IF NOT EXISTS group_senders (
            gid       INTEGER NOT NULL,
            sender_id INTEGER NOT NULL,
            name      TEXT DEFAULT '',
            cnt       INTEGER DEFAULT 0,
            last_ts   INTEGER DEFAULT 0,
            PRIMARY KEY (gid, sender_id)
        );
CREATE INDEX IF NOT EXISTS idx_gs_gid_last ON group_senders(gid, last_ts DESC);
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
CREATE TABLE IF NOT EXISTS group_activity (
            gid   INTEGER NOT NULL,
            day   INTEGER NOT NULL,
            hour  INTEGER NOT NULL,
            cnt   INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (gid, day, hour)
        );
CREATE INDEX IF NOT EXISTS idx_ga_gid_day ON group_activity(gid, day);
CREATE TRIGGER IF NOT EXISTS msg_ai_activity AFTER INSERT ON messages BEGIN
            INSERT INTO group_activity(gid, day, hour, cnt)
            VALUES (new.gid,
                    CAST((new.created_at / 1000 + 28800) / 86400 AS INTEGER),
                    CAST(((new.created_at / 1000 + 28800) % 86400) / 3600 AS INTEGER),
                    1)
            ON CONFLICT(gid, day, hour) DO UPDATE SET cnt = group_activity.cnt + 1;
        END;
CREATE TRIGGER IF NOT EXISTS msg_ai_linkhost AFTER INSERT ON messages
        WHEN new.url_objects NOT IN ('','[]','{}') AND json_valid(new.url_objects) BEGIN
            UPDATE messages SET link_host = (SELECT CASE WHEN lower(h) LIKE 'www.%' THEN substr(lower(h),5)
                           ELSE lower(h) END
               FROM (SELECT CASE WHEN coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')) LIKE 'http%' AND instr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),'://')>0 THEN
        CASE WHEN instr(substr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),instr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),'://')+3),'/')>0
             THEN substr(substr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),instr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),'://')+3),1,
                         instr(substr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),instr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),'://')+3),'/')-1)
             ELSE substr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),instr(coalesce(
    json_extract(new.url_objects,'$[0].info.url_long'),
    json_extract(new.url_objects,'$[0].object.object.url'),
    json_extract(new.url_objects,'$[0].object.object.target_url'),
    json_extract(new.url_objects,'$[0].url_ori')),'://')+3) END
        ELSE '' END AS h)) WHERE id = new.id;
        END;
CREATE INDEX IF NOT EXISTS idx_msg_link_host ON messages(gid, link_host, created_at)
            WHERE link_host != '';
CREATE INDEX IF NOT EXISTS idx_msg_attitude ON messages(gid, created_at)
                         WHERE ((attitude_data LIKE '%_wcd_live_attitude%'
                                 AND attitude_data NOT LIKE '%"attitudes": []%')
                             OR (attitude_data NOT LIKE '%_wcd_live_attitude%'
                                 AND (attitude_data NOT IN ('','{}')
                                      OR raw_json LIKE '%"attitudes": [{%')));
CREATE INDEX IF NOT EXISTS idx_msg_kind_image_text ON messages(gid, created_at, text) WHERE media_type=1;
CREATE INDEX IF NOT EXISTS idx_msg_kind_file_text ON messages(gid, created_at, text) WHERE media_type=5;
CREATE INDEX IF NOT EXISTS idx_msg_kind_link_text ON messages(gid, created_at, text)
            WHERE (media_type IN (11,13,14)
                   AND (media_type IN (11,14)
                        OR (url_objects NOT LIKE '%"object_type": "video"%'
                            AND TRIM(url_objects) NOT IN ('','[]','{}')
                            AND raw_json NOT LIKE '%"is_redenvelope": 1%'))
                   AND msg_type=321);