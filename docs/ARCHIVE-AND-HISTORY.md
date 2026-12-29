# 聊天归档、存储管理与全量历史同步（工程说明与验收记录）

对应需求：`docs/ARCHIVE-AND-HISTORY-REQUIREMENTS.md`（v1.0）。本文记录**实现方式、数据模型、
失败恢复路径、自动化验证结果**，以及仍然属于「待确认 / 未验证」的部分。没有实测过的条目
一律标明，不做「已完成验收」的结论。

代码位置：`desktop/core/src/service/usage.rs`（存储分类 / 计划 / 清理）、
`desktop/core/src/service/history_sync.rs`（历史任务引擎）、`desktop/core/src/schema.sql`（新表）、
`desktop/core/src/service.rs`（路由与能力位）、`desktop/core/src/bin/native.rs`（HTTP 路由约束）、
`frontend/index.html` `frontend/app.js` `frontend/style.css`（存储页 / 聊天记录页 / 确认框）。

---

## 1. 数据模型（账号库 `messages.db`，随库迁移 / 备份）

| 表 / 列 | 用途 |
|---|---|
| `messages.history_only`（新增列，旧库由 `enter()` 的 ALTER 补齐） | `1` = 仅由「获取全部历史消息」补录。`History::counts` 与 `bootstrap` 的未读统计排除它；实时 / 增量再收到同一条时由 `archive::save` 清 0。 |
| `assets(path PK, sha256, size, role, kind, dev, ino, links, mtime, state, checked_at)` | 每次统计时的文件清单与内容摘要缓存（下次统计复用摘要，不重复读盘）。`role` = archive/personal/cache。 |
| `asset_refs(path, gid, mid, purpose, remote_key)` | 预留的引用登记表（本次统计把「被消息 / media_files / 收藏引用」的路径视为在用，一律不清理）。 |
| `storage_plans(id PK, created_at, fingerprint, items, bytes, status)` | 清理计划：`fingerprint = uid:账号根:清单摘要`，只保留一份 `active`。确认清理后 `status='done'`，重放同一 `plan_id` 被拒。 |
| `asset_aliases(key PK, path, mime, sha256, size, created_at)` | 清理缓存副本前登记的「同 key 内容别名」：离线读同一 URL 时（`cache/native/<key>` 已删）切到 `media/**` 归档原件；每次使用复核大小与 sha256，对不上就弃用。 |
| `video_sources(oid, quality, cache_id, url, duration, created_at)` PK `(oid, quality)` | oid 视频的来源映射（每档画质一行；旧库 oid 单主键自动迁移）：断网时靠它定位 `cache/native/<sha256(cache_id)>` 或内容别名。首次联网解析元信息时写入；本地缺失时才联网重取并更新（含时长）。 |
| `history_tasks(id PK, gid, uid, mode, state, boundary, cursor, oldest_ts, newest_ts, expected_from, pages, seen, added, existing, confirm, attempts, error, retry_at, created_at, updated_at, until_ts, max_msgs, gen)` | 每账号每群一条历史任务（断点、游标、计数、错误、退避、范围选项、指令代次 `gen`）。 |
| `history_seen(task, mid)` PK | 去重账本：同一任务里同一条消息只计一次（重叠页、重试、崩溃重放）。 |

## 2. 存储分类与清理规则（默认拒绝删除）

`storage/usage` 每次重新统计并生成计划；分类（`categories`）：

| 分类 | 来源 | 是否可清理 |
|---|---|---|
| `program` 桌面程序 | `native.exe` / `WeiboChatDesk.exe` / `storage.exe` / `runtime` / `LICENSE` | 否 |
| `database` 消息数据库 | `messages.db*` | 否 |
| `images` / `video` / `voice` / `files` | `media/**`（按扩展名） | 否（归档） |
| `favorites` 收藏及其他 | `favorites/**`、`stickers/**` | 否（归档） |
| `other` 其他本地数据 | 配置、阅读水位、档案、草稿等账号根下的其它文件 | 否（个人数据） |
| `unknown` 待确认数据 | 未能证明可再生的缓存：无归档原件的 `cache/native/<key>`、`cache/proxy/**`、其它 cache 文件 | 否（保留） |
| `cache` 可再生缓存 | 通过下面三条验证的缓存文件 | 是（进入计划） |

**唯一可清理来源是 `cache/**`，并逐件验证**：

1. **内容副本**（仅 SHA 相同不足以证明可读，必须能证明「原 URL 离线读取可切到归档」）：
   - `cache/native/<64hex>`：内容 SHA-256 与某份 `media/**` 归档原件一致（大小 + 摘要），**且清理时会登记 `asset_aliases(key → 归档原件)`**；删前复核归档原件存在 / 大小 / 摘要一致，离线读同一 URL 时经别名切到归档；
   - `cache/proxy/<2hex>/<40hex>.*`：只有与归档原件**同一个 inode 的硬链接副本**（`links>1` 且 inode 在归档集合里；内容仍由归档路径持有、删除只去掉重复目录项）才可清理；其它 proxy 文件无法证明 URL 可切归档 → 留「待确认」；
2. **派生件** `cache/native/<64hex>.<suffix>` 的后缀取 `native_key` 的**完整后缀**（`local.jpg` / `full.jpg` / `upright.mp4`；按最后一个点截会漏计）：
   - `.mime`：**与原始响应一组保护**——只有原件本身在本次计划里（被删）时才连带清理（别名里已记 mime）；原件保留时 .mime 不单独删；`.mime` 缺失时 `media()` 按文件头嗅探自动修复后离线可用；
   - `.local.jpg` / `.full.jpg` / `.mp3` / `.upright.mp4`：原件保留，且**清理前实际重建到临时目录成功**（`verify_rebuild`：HEIC→JPEG / AMR→MP3 / 竖屏视频转码，产出非空）才列入——不再只看 `ffmpeg -version`；统计时验证一次、删除前再验证一次；
3. 超龄临时残片：只限 `cache/native/` 下的 `heic-*` / `.dedup-*` 临时目录与 `*.tmp`（静置 ≥ 24 小时）；不再凭任意 `.tmp` 后缀或缓存目录名判定可删。

其它守卫：

- 被 `messages.media_local_path` / `media_files.local_path` / `favorites/**` / `stickers/**` 引用的路径一律不清理；
- 硬链接只算一次：同一 inode 的多个链接全部都在本次计划里（`links == count`）才把大小计入 `reclaim`，否则 `reclaim = 0`（共享原件的缓存副本可以删，但释放 0 B）；`shared` 为不重复计入的字节；
- 身份核验：`dev/ino/links/size/mtime` 全部一致才动手；**删除前在资源锁内重新打开候选，核对身份并重算真实字节 sha256 与计划摘要一致**（不再用统计时的缓存摘要授权删除；等长改写 + 恢复 mtime 的原地替换也会被拦住）；副本的归档目标同样重新打开核对大小与真实摘要；统计之后原文件被替换、改链接数、或新增引用 → 该条跳过，不写别名、不连带删 `.mime`；读盘与重建在全局提交锁之外，锁内只做快速身份复核 + 别名登记 + 删除；
- 删除前在 `dedup::commit_guard()` + 与下载 / 解码共用的资源锁（`cache/native/<key>` 的 key 就是 64hex 文件名，`try_lock` 失败即跳过）内再次复核；
- 只删 `cache/` 下普通文件（`plain()` 拒绝符号链接 / 目录联接 / 重解析点）；不递归删目录；
- 视频读取入口本地优先：`/api/video` 的直链与 `oid` 分支先解析本地缓存原始响应（缺 `.mime` 时按文件头嗅探修复）、再查 `asset_aliases` 内容别名（清理副本时登记的归档映射），都不可用才 `open_remote` 联网；`oid` 的视频统一由 `resolve_local_videos(oid)` 解析（默认播放 / 显式 `q` / 画质菜单共用）：把 `video_sources` 映射与 0.6.3 旧缓存（只按 `sha256("{oid}-{画质}")` 存文件、无映射，含未识别标签 q0…q9）一起枚举出全部本地可用档，缺失索引一次补齐；默认档统一优选 720p → 480p → 1080p → q0, q1, …（顺序与并发无关）；指定 `q` 只认该档；解析结果按 oid 缓存在 `Account::video_memo`（空结果不缓存；清理 / 新下载提交后失效，`epoch` 代次阻止旧查询回填），Range 请求不重复查表或探测；别名的 sha256 复核用可靠变更标记记忆化（NTFS `ChangeTime` + 文件身份 + 大小，原地改写并还原 mtime 也会被发现；拿不到标记则重新校验）。无法反查的哈希文件保留不动；本地缺失 / 映射过期才 `remote::video` 重取有效地址与时长并写回 `(oid,quality)` 行（不再用旧 URL 直接联网、失败不刷新）；域名白名单与 `duration > 600s` 不落缓存策略不变；Range 由 `serve` 处理。`/api/videoinfo`（画质菜单）本地优先：有本地可播画质就立刻返回（断网可用，`default` = 不带 `q` 实际播放所选的档），2 秒短超时尝试合并远端画质列表与元信息；本地一档都没有才纯远端查询。
- **旧接口停用**：`storage/clear-cache` 一律返回错误「旧版清理接口已停用…」，只传 `confirm` 不再删除任何文件；`storage/clean` 必须带 `plan_id` + `sess` + `confirm:true`，且 `plan_id` 属于当前账号与当前账号根；
- 统计失败不会显示 0 可清理：扫描异常直接返回错误；`unknown` 作为独立分类单列「待确认」。

## 3. 全量历史同步（`history_sync.rs`）

- **任务模型**：`history_tasks` 每账号每群一条。`state ∈ queued | running | paused | stopped | waiting_net | waiting_rate | waiting_login | no_space | error | done`。`boundary` 第一页最新 mid（固定上边界）；`cursor` 下一页 `max_mid`（无损字符串）；`mode ∈ default | messages`。
- **分页**：沿用 `groupchat/query_messages`（`count=50`，`max_mid` 游标，`upstream::Reader` 的鉴权 / 退避 / 业务错误不上当「到头」原逻辑不变）。**游标必须严格向更早推进**，否则记 `no_progress`，3 次后转 `error`，游标不动。
- **完成判定**：只有**连续两次空页**（同一游标重放）才 `done`（界面文案为「已到可确认边界（连续两次空页 · 待复查）」——平台协议没有公开的终止依据，只能说明「暂未发现更早消息」，保留「重新检查缺口」复查）；单次空页只把 `confirm` 加一，继续同一游标再请求（H07）。
- **指令代次 `gen`**：暂停 / 停止 / 继续 / 重试 / 重扫都会 `gen+1`；所有状态与进度写入都是有条件的（`WHERE id=? AND gen=? AND state='running'`）——在途请求迟到返回的成功页、空页、失败、限流响应一律作废（整页回滚、计数与断点不动），不能把任务改回运行中或 done。页内出现无法解析的行 / 跨群行 / 同 mid 已在别的群 → 整页不提交，`error` 分别记 `bad_message` / `foreign_message` / `conflict`。
- **媒体资格**：历史任务登记媒体待办与实时入队（`Account::enqueue`）同一口径——图片按 `config.image_whitelist` 过滤（空=全部），附件按文件设置 `auto`（关时记 `deferred`），`mode=messages` 不登记；下载器 `download_one` 下载前再按当前白名单复核（配置收紧后旧队列转 `deferred`，不会绕过新策略）。
- **事务**：网络 / 解析在事务外；一页一个 `BEGIN IMMEDIATE`：`history_seen`、新消息（`history_only=1`）、`media_files` 待办、任务计数与游标一起提交；提交前复核任务状态（在途被暂停 / 停止则整页丢弃，游标与计数都不动）。已存在的消息**只计数不覆盖**（文本升级仍只针对占位文件名）。
- **媒体**：`default` 模式为 `media_type ∈ {1,5}` 且带 `fid` 的消息写 `INSERT OR IGNORE INTO media_files(...)`，后续仍由原有下载器按图片白名单 / 文件设置处理；`messages` 模式不登记——只存消息本身。
- **本机未读隔离**：`history_only=1` 的行不计未读（`History::counts`、`bootstrap` 都加了 `COALESCE(history_only,0)=0`）。实时 / 增量再次收到同一条时 `archive::save` 把该行 `history_only` 清 0 → 按原规则只计一次。不修改读水位、不推送 `messages` 事件（静默入库）。
- **预计最早时间 E**：北京时间下 `T` 回退两个自然年（闰日回 2 月最后一天，保留时分秒），与有效入群时间取较大值；`picked` 行给了 `joined_at` 才用（支持秒 / 毫秒时间戳与 `YYYY-MM-DD[ HH:MM:SS]`，纯日期按北京时间 00:00）。E 只用于提示，**不截断**；未知时 `basis="two_years"`。
- **调度**：账号级后台线程（`ChatService::start_online → Account::history_worker`）单请求在途，按 `updated_at ASC` 轮转；每页后 450 ms 间隔；失败退避 `2s × 2^attempts`（上限 120 s），`attempts ≥ 5` 转 `error`。
- **重启**：`enter()` 把 `queued/running/waiting_net/waiting_rate` 的任务改为 `paused` 并标 `error='interrupted'`（「上次中断，继续」），**不自动续跑**；用户点「继续 / 重试」后从原游标继续。
- **不碰官方已读**：不调用任何标记已读接口；确认框与设置页明确写出「读取历史消息可能影响微博官方客户端的已读状态；本功能不会主动修改本机阅读位置」。

### 接口（`native.exe` / `ChatService::api`）

| 路由 | 方法 | 说明 |
|---|---|---|
| `storage/usage` | GET | 重新统计 + 生成计划，返回 `categories / reclaim / plan_id / plan_bytes / plan_items / shared`（同时保留旧字段 `program/database/media/cache/other/reclaim`） |
| `storage/clean` | POST | `{sess, confirm:true, plan_id}` → `{removed, freed, skipped, failed}`；计划确认后失效 |
| `storage/clear-cache` | POST | **停用**，只返回错误 |
| `history/estimate?gids=…` | GET | 每群 `expected_from / basis / joined_ms / local_count / local_earliest` |
| `history/tasks` | GET | 任务列表（含群名、`media_saved / media_pending`） |
| `history/start` | POST | `{sess, gids:[…], mode?}`；同群已有未结束任务则返回原任务（幂等）。可选范围：`until_ts`（毫秒，只取 ≥该时间的历史；跨线的那页只存符合的行）、`max_msgs`（每群最多核对条数 1–2000000；最后一页只存最新剩余的条数）。到范围即 `done`，`error` 记 `reached_until` / `reached_max` |
| `history/task` | POST | `{sess, id, action: pause|resume|stop|retry|rescan|media}`；`media` = 补齐历史媒体：把该群 `failed`/`deferred` 的媒体待办重新排回 `pending`（下载器仍按现有白名单 / 文件设置处理），返回 `requeued` |
| `bootstrap` | GET | 新增能力位 `storage_plan: bool`、`history: {enabled, version}`（演示 / 无账号时为 false，前端不显示入口） |

`native.rs` 的路由约束：`storage/clean`、`history/start`、`history/task`、`storage/clear-cache` 为 POST-only；`history/tasks`、`history/estimate`、`storage/usage` 为 GET-only；错误信息透传白名单已加对应路由。

### 前端

- 设置 → 存储空间：展示 `program / database / images / video / voice / files / favorites / other / unknown / cache` 十类；「可清理 X（N 个文件）」+「清理缓存」→ 确认行显示「预计释放 X。只清理本机可以重新生成的副本和无用临时文件，保留聊天记录、图片、视频、语音、文件及收藏。」→ 确认后 `storage/clean` → 自动重新统计。旧后端（`storage_plan` 缺失，如网页版）继续走旧接口。
- 设置 → 聊天记录（`#st-history-tab`，仅 `boot.history.enabled` 时出现）：群勾选 + 全选、预计可追溯到 / 本地条数、任务卡片（状态、日期范围、页数 / 已核对 / 新增 / 已有、媒体已保存 / 待处理、原因、下次重试、最后保存时间）与逐任务按钮（暂停 / 停止 / 继续 / 重新检查缺口 / 有待办媒体且不在运行时出现「补齐媒体」）；页签打开时 2 秒轮询 + 收到 WS `history_task` 事件即时刷新。
- 群聊标题栏新增 `#btn-history`（「获取全部历史消息」）→ 同一个确认框（账号、目标群、各群预计最早日期与本地最早消息、媒体策略二选一、风险提示、可用空间提示）→ 确认后创建任务并跳到聊天记录页。

## 4. 已做的自动化验证（本轮实测）

| 命令 | 结果 |
|---|---|
| `cargo test --manifest-path desktop/core/Cargo.toml --release --locked --offline --lib` | 116 passed, 0 failed（2 ignored：1 既有 + 1 验收规模压力，手动跑） |
| `cargo test --release --locked --offline`（desktop 壳：storage 20 + main 28 + storage_cli 24） | 全部通过 |
| `cargo build --release --locked --offline --bins`（desktop 壳 + storage.exe）与 `core --bin native` | 编译通过（无 warning） |
| `node tests/*.test.js`（全量前端 / 浏览器测试，串行，含新增 `storage_history.browser.test.js`） | 全部通过（0 失败） |
| `node tests/storage_history.browser.test.js`（无头 Chromium，离线假后端，四个场景：storage / history / legacy / narrow(430×820 深色)） | `OK storage & history browser` |

新增的 Rust 测试（`service/usage.rs`、`service/history_sync/tests.rs`，并改写了 `service/write.rs::shared_download_and_storage_cleanup` 以适配计划式清理）：

| 场景 | 覆盖内容 | 结果 |
|---|---|---|
| S01（部分） | 缓存里没有归档原件的图片 / 未分类旧文件 → 进「待确认」，不进计划；清理后仍在 | 通过（`only_verified_derived_copies_are_reclaimable`） |
| S03 | 受保护原图 + 与它硬链接的缓存副本：可删但 `reclaim` 不计（`links>1`）；独立可重建转码仅在本机 ffmpeg 可用时列入；未分类旧文件保留；删后原件内容不变 | 通过（同上） |
| S04（部分） | 统计后原件被同大小文件替换 → 该条跳过（removed 0 / skipped 1）；恢复后重新统计再确认 → removed 1；`plan_id` 过期 / 错误 sess / `confirm:false` 全部拒绝 | 通过（`stale_plan_and_changed_files_are_skipped`、`classification_counts_protected_data_and_legacy_route_is_disabled`） |
| S05（部分） | 旧 `storage/clear-cache` 被拒且文件不动；未确认 / 错凭证拒绝清理 | 通过（同上） |
| S07（部分） | 展示 / 下载 / 并发展示后上游只请求 1 次，清理不删归档原件，清理后再看仍 0 次请求 | 通过（`write.rs::shared_download_and_storage_cleanup`） |
| S08（部分） | 清理时该资源被下载锁占用 → 跳过；重新统计后可清理 | 通过（同上） |
| H02 | 两年前回退、闰日、入群时间早于 / 晚于两年、未知、未来时间；E 与 `basis` 正确；日期型入群时间按北京时间 00:00 | 通过（`estimate_uses_local_join_time_or_two_year_floor`） |
| H03（核心） | 3 页 50/50/20 + 重叠边界 → `pages=3`、`seen=120`、`added=100`、`existing=20`、`added+existing==seen`；重复全扫不重复计数；重复点击开始返回同一任务 | 通过（`multi_page_history_counts_once_and_keeps_unread_isolated`） |
| H04（部分） | 跨群行 → `foreign_message`；字段无法解析 → `bad_message`；同 mid 跨群冲突 → `conflict` 且原行不被改写；重复 / 不前进的游标 3 次后 `error`、断点不动 | 通过（`foreign_bad_and_conflicting_pages_stop_without_advancing`、`stalled_cursor_becomes_error_and_retry_continues`） |
| H05/H06（部分） | 第一页提交后「退出」再进入 → 任务 `paused`+`interrupted`，不自动发请求；点继续从 `cursor` 续翻（不重抓第一页）；停止后不再请求且保留断点与计数 | 通过（`restart_pauses_interrupted_tasks_and_resume_continues`） |
| H07（部分） | 单次空页不判完成；空页后恢复能继续；连续两次空页才 `done` | 通过（`single_empty_page_does_not_finish_and_recovers`） |
| H08（部分） | 网络 / 服务端拒绝 / 登录过期：状态分别 `waiting_net` / `rejected` / `waiting_login`，退避时间写入 `retry_at`，失败页游标不前移；重试后继续、计数不漏不重 | 通过（`network_failures_back_off_and_keep_checkpoint`） |
| H10（边界） | 补录后本机未读不变、总条数增加；实时再收到同一条 → `history_only` 清 0（转正常资格）；水位不被改写 | 通过（`multi_page_history_counts_once_and_keeps_unread_isolated`） |
| H12（部分） | `mode=messages` 不登记媒体待办；默认模式登记 `media_files` 待办（后续按图片白名单 / 文件设置处理） | 通过（`messages_only_mode_skips_media_and_default_enqueues_them`） |
| H11 | 先到撤回通知（`recall_mids=["2000"]`）后到原文：撤回通知保持不变且对象入库；本地较新的正文 / 表态（`_wcd_live_attitude`）/ `history_only=0` 资格不被旧历史版本覆盖；已有消息缺失的 `media_files` 待办被补齐 | 通过（`more_tests::recall_and_newer_local_state_survive_history_import`） |
| 补齐历史媒体 | `history/task action=media`：`failed` 的媒体待办重新排回 `pending`（本群），其它群的状态不动 | 通过（同上） |
| 小型压力 | 900 个文件（500 归档 + 400 缓存，其中 1 个同内容副本）统计 301 ms、二次统计 221 ms；5000 条消息 100 页历史补录 6155 ms | 通过（`more_tests::stress_history_pages_and_storage_scan`） |
| 验收规模压力（ignored，手动） | **10 万条消息 / 2000 页**：109420 ms（≈55 ms/页）；**1 万个缓存条目 + 300 归档**：首次统计 4416 ms、二次 3625 ms（release、本机 SSD、临时目录；`cargo test ... --lib acceptance_scale -- --ignored --nocapture` 输出 `ACCEPTANCE …`）。`pages=2000 / seen=100000 / added=100000` | 通过（`extra_tests::acceptance_scale_100k_messages_10k_cache`） |
| H11（引用） | 先到引用（`quote_resolve` 带 `exclude_mid`，同秒匹配）解析为空；原文被历史补录后再解析 → 命中 `mid=3000`、`exact=true` | 通过（`extra_tests::quote_first_then_original_resolves`） |
| 旧库升级兼容 | 手工造「旧 schema」的 `messages.db`（无 `history_only` / `attitude_data` / `link_host` 等列）→ `enter()` 自动补列且 `history_only` 是 INTEGER（TEXT '0' 会让 `COALESCE(...)=0` 失效）；旧客户端写法（不带该列）写入默认 0、照常计未读；旧数据可读出 | 通过（`extra_tests::old_database_gets_history_only_column`） |
| S06（部分）：页内写入失败回滚 | 触发器在插入第 2 条时 ABORT → 整页回滚：2 条消息、去重账本、游标、页数、计数全部不动；去掉触发器后同一页重试 → `pages=1 / seen=2 / added=2`，与无故障一致 | 通过（`extra_tests::page_write_failure_rolls_back_then_retry_keeps_counts`） |
| H08（限流） / 空间不足 | 429 → `waiting_rate` + `error=rate_limited`、退避 ≥30 s、游标不动、退避后继续；剩余空间 < 8 MiB → 默认模式 `no_space` 且**不发请求**；`mode=messages` 仍可继续 | 通过（`extra_tests::rate_limited_and_no_space_are_separate_states`） |
| S02（缩减版）：断网冷启动 | 原图下载进 `media/` + 本地附件 → 重新 `enter()`（冷启动）并把网络 mock 设成「一访问就失败」：`media?fid=` 返回 200 且字节一致、mock 计数 0；消息列表图片指向 `/api/media?fid=…`、附件 `local=true`；存储统计跑两轮 `reclaim=0`、归档/附件都在 | 通过（`extra_tests::offline_cold_start_keeps_local_media_readable`） |
| S04/S06/S08（存储失败路径） | 篡改计划指纹 → 拒绝；损坏 `items` JSON → 不崩、removed 0；统计后条目被移走 → skipped 1、failed 0、removed 0；再统计 `reclaim=0` | 通过（`extra_tests::storage_plan_failures_are_safe`） |
| H12（白名单） | `image_whitelist=88`：非白名单发送者的图片不登记待办、白名单内的登记、文件消息（media_type=5）不受图片白名单限制 | 通过（`extra_tests::image_whitelist_and_file_messages_are_gated`） |
| 实时与历史交错 | 先有 1 条实时消息与历史页重叠 → 该页 `existing=1 / added=49`；翻页途中再来 1 条实时（比固定上边界新）→ 未读只算这条；补录完成后 `total=101 / history_only=99`、重叠那条仍是正常资格、未读不变 | 通过（`extra_tests::live_messages_arriving_during_import_are_not_lost_or_double_counted`） |
| S09（窄窗口 + 深色，布局） | 430×820 + 深色主题：存储页九行、横向溢出 0、清理按钮完整可见；聊天记录页横向溢出 0、确认框不超窗口宽、内部无横向滚动、开始按钮可见 | 通过（`tests/storage_history.browser.test.js` 的 narrow 场景） |
| H01 / H13 / S09（UI 部分） | 无头浏览器：存储页十类展示、可清理字节、点清理先出确认行（含「预计释放…保留聊天记录、图片、视频、语音、文件及收藏」）、确认才 POST `storage/clean`（带 `confirm:true` / `plan_id` / `sess`）、清理后自动重新统计；聊天记录页群列表（按近两年 / 按入群时间两种估算文案、本地条数）、任务卡片（状态、页数 / 已核对 / 新增 / 已有、媒体已保存 / 待处理、预计可追溯）、全选、点「开始」先出确认框（账号 / 目标群 / 预计边界）、媒体策略按选择提交 `gids` / `mode` / `sess`、开始后列表新增「群B · 排队中」、点暂停发 `history/task pause`、标题栏按钮默认选中当前群、取消零请求 | 通过（`tests/storage_history.browser.test.js`） |

### 未验证 / 待确认（不要当作已通过）

- **平台协议**：`max_mid` 语义（「取比这个更旧的」、返回从旧到新、游标 = 本页最旧 id）与 Python 线上实现 `weibo_im/crawler.py::fetch_messages` / `_backfill_group` 的注释与逻辑一致（`msgs[0]` 为最旧、`msgs[-1]` 截止判断），属于**静态交叉印证**；本轮仍未用真实账号或抓包复核。结束判定不同：Python 把 `len<50` 也当结束，本实现只认连续两次空页（更保守）。
- **S02 完整金标准**：只做了「原图 + 文件附件 → 冷启动断网可读」的缩减版；卡片封面、原博视频、动态图两分量、表情、HTML 附件、收藏、跨群引用没有逐项纳入这条离线测试。
- **S06 真实故障**：已覆盖页内写入失败回滚、统计后替换/丢失、指纹/计划损坏；**没有**真实杀进程（断电 / 强杀）、磁盘写满、只读卷、外置盘拔出、SQLite 索引损坏的注入。只读文件在 Windows 上会被 Rust `remove_file` 直接删掉，`failed` 计数（系统拒绝删除）没有确定性注入手段，仅保留代码路径。
- **S09 视觉验收**：只做了窄窗口 + 深色的布局断言（无横向溢出、按钮可见），没有人工 / 截图逐项目检；窄窗口下顶栏按钮按溢出规则可能收进「更多」菜单，这条没有单独断言。
- **H01**：群入口 / 合并入口 / 批量入口三条路径只验证了「标题栏按钮（当前群）」与「设置 → 聊天记录（多选群）」两条；合并视图的群菜单入口未单独加按钮（由设置页多选覆盖同一任务中心）。
- **H12 剩余**：视频断点续传 / 版本变更沿用既有 `stream_mp4` + `pipe` 的「只有完整响应才缓存」逻辑（既有测试 `incomplete_response_is_never_cached`），本轮没有重新验证视频层面的续传；文件大小限制由既有 `attachments.rs::policy_and_unknown_length` 与 `write.rs::file_settings_defer_and_resume` 覆盖。
- **联合压力验收**：只做了「单任务 10 万条 + 1 万缓存条目」的规模测量（见上表）与单元级的实时/历史交错；**没有**做「迁移 + 历史同步 + 实时消息 + 清理 + 断网 + 重启」全部交错的长跑，也没有测 P95 落库→界面时延、内存峰值、滚动帧时间这些阈值指标。
- **旧安装包**：用「旧 schema 的库 + 旧客户端写法」模拟通过（新版本升级旧库、旧客户端写新库默认 0）；**没有**真的拿旧版 `WeiboChatDesk.exe` / `native.exe` 安装包对新数据目录跑兼容。
- **未建模**：`waiting_rate`（429）与 `no_space`（< 8 MiB）已建模并有测试；「边界待确认」不单独成状态——采用「相邻页重放（连续两次空页）」作为已记录并测试的边界规则（见第 3 节完成判定），无合法游标的页转 `error`。剩余 8 MiB 阈值是防写爆的底线，不是配额策略。
- **WAL / 备份一致性**：新表随 `messages.db` 一起迁移、备份；`storage.exe` 的迁移清单逻辑没有改动，未针对新表重跑迁移回滚演练。

## 5. 已知限制（设计取舍）

- 清理安全性（QA-064 复检后收紧）：缓存副本只有在「能建立同 URL 内容别名切到归档（清理时复核归档大小 + sha256 并写 `asset_aliases`）」或「与归档原件同 inode 的硬链接副本」时才可清理——仅 SHA 相同不再算证明；`.mime` 与原始响应成组保护（不单独删；缺失时按文件头嗅探修复）；`.local.jpg/.full.jpg/.mp3/.upright.mp4` 清理前**实际重建一次**（统计时与删除前各一次，失败即保留）；临时残片只认 `cache/native` 下的 `heic-*` / `.dedup-*` / `*.tmp`（≥24h）。Q1 复现用例 `qa064_offline_after_clear`（唯一缓存配图 + .mime，断网清理后仍可读）通过。
- 增量同步（QA-064）：桌面版恢复 `native_progress`（boundary / cursor / top / up）与 `native_pending` 的独立增量状态——空库首启才限 100 条；非空库按边界补齐断线缺口（不当「撞见已知即停」），一轮 20 页翻不完返回 `partial` 并保留游标续补；`history_only` 行不被当作连续边界。测试：`qa064_disconnect_gap_over_pages_is_filled_not_reported_done_early`、`large_gap_over_budget_is_partial_and_resumes_on_next_sync`、`orphan_known_message_does_not_fake_continuity`。
- 合并时间线（QA-064）：前端合并视图改为**按群独立游标**（每群用本群当前最早一条查本地，不足 60 条再按群向服务器按需取一页；每群各自记录还有更早 / 已到头 / 失败重试），不再用全局最早一条套所有群。测试：`merge_layout` 的 `mergeSkewedCursor`（A 100 条较新 / B 1 条很旧 → 101 条不丢）、Rust `qa064_merge_cursor_per_group_cursors_collect_all`。
- 历史任务并发（QA-064）：`history_tasks.gen` 指令代次；暂停 / 停止 / 继续 / 重试 / 重扫 `gen+1`；所有写入 `WHERE id=? AND gen=? AND state='running'` 有条件提交，迟到的成功 / 空页 / 失败 / 限流响应作废。测试：`pause_inflight_empty_page_does_not_flip_state_back_to_running`、`pause_then_resume_rejects_old_generation_response`。
- 历史媒体白名单（QA-064）：历史补录入队与实时 `enqueue` 同口径（图片 `image_whitelist`、附件 `auto` 开关），`download_one` 下载前按当前白名单复核（收紧后旧队列转 `deferred`）。测试：`history_backfill_respects_image_whitelist`。
- 历史任务按「连续两次空页」确认边界（相邻页重放规则）：界面文案已改为「已到可确认边界（连续两次空页 · 待复查）」，不声称「已获取全部可访问历史」；若实网发现空页不能代表到头，只需调整 `CONFIRM_EMPTY` 或改判据。
- 剩余空间阈值 `MIN_FREE = 8 MiB` 只检查数据库卷（`disk_free` 用 `GetDiskFreeSpaceExW`，非 Windows 不检查）；不足时默认模式 `no_space`、`messages` 模式继续。
- 「补齐可访问的历史媒体」只做了「按群重新排队失败/跳过的待办」（`history/task action=media` + 任务卡片「补齐媒体」按钮）：没有按媒体种类 / 大小单独筛选的专门面板，`default` 模式登记待办后仍由既有下载器按当前设置处理。
- `waiting_rate`：只有 `upstream::Reader` 4 次重试都拿到 429 才返回 `Failure::RateLimited`（期间内部已按 4s 基数退避），任务再退避 ≥30s；单次 429 仍由 Reader 内部重试吸收。`no_space` 只看数据库卷剩余空间（< 8 MiB），不检查媒体卷 / 临时卷。
- 历史任务进度只由页面轮询 + WS `history_task` 事件刷新；事件是尽力而为，关掉面板不影响后台任务。
- **QA-064 第二轮已修**：`history_only` 口径统一——渲染透传 `history_only` 标志，前端 `unreadSince` / `unreadSnapshot` / `seenBoundaryMsg` / `firstUnreadNodeOf` / 未读胶囊（含 DOM 节点 `data-hist="1"`）都不把它算未读；「首条未读」定位走 `/api/newer?skip_history=1`（Rust `History::page_visible`，排除 `history_only` 行），普通翻页 / 搜索仍读得到补录行。测试：`qa064_first_unread_after_history`、`unread_race` 第 7 组。
- **仍未做**：联合验收（清理 + 迁移 + 实时 + 全量同步 + 断网 + 重启交错）未按需求文档 6.3 跑完；零水位 / 跨水位补录的侧栏与重启展示只做了单元级覆盖。
