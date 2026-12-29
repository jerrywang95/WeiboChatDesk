CREATE TABLE groups (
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
CREATE TABLE messages (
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

            -- 演示消息与真实历史数据库使用相同的未读资格字段。
            history_only     INTEGER NOT NULL DEFAULT 0,

            -- 原始数据
            raw_json         TEXT DEFAULT ''
        );
CREATE TABLE media_files (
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
CREATE INDEX idx_msg_gid   ON messages(gid);
CREATE INDEX idx_msg_gid_ctime ON messages(gid, created_at);
CREATE INDEX idx_msg_mtype ON messages(msg_type);
CREATE INDEX idx_msg_ctime ON messages(created_at);
CREATE INDEX idx_msg_mid   ON messages(mid);
CREATE INDEX idx_msg_fid   ON messages(fid);
CREATE INDEX idx_msg_search ON messages(gid, created_at, id, text, sender_id);
CREATE INDEX idx_msg_gid_mtype_ctime ON messages(gid, media_type, created_at);
CREATE INDEX idx_msg_gid_stype_ctime ON messages(gid, msg_type, created_at);
CREATE INDEX idx_msg_gid_sender_ctime ON messages(gid, sender_id, created_at);
CREATE INDEX idx_msg_link_host ON messages(gid, link_host, created_at)
            WHERE link_host != '';
CREATE INDEX idx_msg_attitude ON messages(gid, created_at)
                         WHERE ((attitude_data LIKE '%_wcd_live_attitude%'
                                 AND attitude_data NOT LIKE '%"attitudes": []%')
                             OR (attitude_data NOT LIKE '%_wcd_live_attitude%'
                                 AND (attitude_data NOT IN ('','{}')
                                      OR raw_json LIKE '%"attitudes": [{%')));
CREATE INDEX idx_msg_kind_image_text ON messages(gid, created_at, text) WHERE media_type=1;
CREATE INDEX idx_msg_kind_file_text ON messages(gid, created_at, text) WHERE media_type=5;
CREATE INDEX idx_msg_kind_link_text ON messages(gid, created_at, text)
            WHERE (media_type IN (11,13,14)
                   AND (media_type IN (11,14)
                        OR (url_objects NOT LIKE '%"object_type": "video"%'
                            AND TRIM(url_objects) NOT IN ('','[]','{}')
                            AND raw_json NOT LIKE '%"is_redenvelope": 1%'))
                   AND msg_type=321);
