# 微博 WebIM 发送协议（公开黑盒观测整理）

> 依据网页版聊天（`https://api.weibo.com/chat`）可观察到的公开行为整理。
> 本文面向维护者。上游协议示例和项目界面提供的操作范围不同。群聊操作见[发送与互动](FEATURES.md#发送与互动)。
> Python 版见 `backend/send.py`。Rust 桌面版见 `desktop/core/src/service/write.rs` 和 `desktop/core/src/upload.rs`。
>
> 下文 gid / uid / fid / fileToken / 文件名均为**虚构占位**，只说明字段结构，
> 与任何真实账号、群或消息无关。`source=209678993` 是网页版公开的 appkey 常量。

## 概览

| 内容 | 接口 | 关键字段 |
|---|---|---|
| 群文字 / 表情 | `POST /webim/groupchat/send_message.json` | `content`、`id`(gid)、`media_type=0` |
| 群图片 | `fileplatform/init.json` → `uploadx.json` → `send_message.json` | `media_type=1`、`fids`、`content=分享图片` |
| 群文件 | 同上，`type=dm_attachment_default` | `media_type=5`、`content=文件名` |
| 群视频 | `/webim/2/multimedia/init.json` → `up.video.weibocdn.com/2/multimedia/upload.json` → `send_message.json` | `media_type=10`、`annotations.video_pic_fid` |
| 群动画表情 / 表情包 | `picupload.service.weibo.com/interface/pic_upload.php` → `send_message.json` | `media_type=15`、`pids`、`annotations.gif_source/gif_type` |
| 私信 | `POST /webim/2/direct_messages/new.json` | `text`、`uid` |

公共约定：

- 全部是 `application/x-www-form-urlencoded`（POST body）或 GET query；`source=209678993`
  是网页版自己的 appkey，必须带。
- 认证就是浏览器 Cookie（`SUB` / `SUBP` / `ALF` 等），没有独立 token。
- **HTTP 200 也可能是失败**：`{"error":"auth by Null spi!","error_code":21301}` 表示 cookie
  失效。任何实现都必须先看响应体里的 `error_code`，不能只看 HTTP 状态码。
- **最终发送响应要验收**：`send_message.json` 成功时必须带有效 `id` 或 `mid`，且
  `result` 不为 `false`、`error_code` 为 0/缺省。`result=false` / 非 0 `error_code`
  是明确拒绝；HTTP 200 但没有消息 ID、HTTP 200 但响应体被截断/不是 JSON、或者读响应
  时连接中断，都属于「结果未知」——可能已发出，必须提示用户去群里核对，不能当作失败
  清掉草稿诱导重发，也不要自动重试。上传初始化/分片响应本来就没有消息 ID，不适用这条
  （它们只要求各自的 `fileToken` / `fid`）。
- **写接口要带页面凭证**：Python 网页版的 `/api/send*`、`/api/recall`、`/api/attitude` 由页面
  发起（带 `Origin`）时必须带 `sess`（bootstrap 下发的 `send.cred`，即当前 cookie 的
  指纹）。与磁盘 cookie 不一致时返回 409 `identity_changed`：换号后的旧页面不能拿新
  账号发消息。无 `Origin` 的命令行调用仍可用，但仍受「实时连接账号 ≠ 磁盘 cookie」
  的拦截（409）。
- `t`（毫秒时间戳）不是必需的，但网页版每次都带；跟网页版一致最省事。

## 一、文字与表情

```
POST /webim/groupchat/send_message.json

content=你好&id=9000000000000001&media_type=0&is_encoded=0&setTimeout=50&source=209678993
```

成功的响应**就是一条完整消息**（可直接喂给解析器落库）：

```json
{"from_uid":900000001,
 "from_user":{"id":900000001,"screen_name":"示例用户","avatar_large":"https://…"},
 "time":1700000000,"id":9000000000000002,"gid":9000000000000001,
 "type":321,"sub_type":0,"content":"你好","media_type":0,"result":true,"mid":9000000000000002}
```

表情不是独立消息类型：网页版点表情只是往输入框插入 `[流泪]` / `[哈哈]` 这样的**文本短语**，
发送时 `media_type=0`，客户端渲染时按 `/webim/emotions.json` 的 `phrase → url` 映射换成图片。
本工具的表情面板复用同一份映射（`S.emoji`），因此不需要额外接口。

`annotations` 是可选字段（网页版会带 `{"webchat":1,"clientid":"…"}`），省略也能发送。

### 引用回复（纯文本格式）

群里**没有独立的 reply / quote 字段**：引用关系就是 `content` 里的纯文本，

```
「被引用消息」\n- - - - - - - - - - - - - - -\n@原作者 我的回复
```

- 分隔行固定 **15 个连字符、每个之间一个空格**（共 29 字符），与网页版逐字节一致。
- 被引用消息本身是引用消息时，把它整段原文（含它自己的 `「」` + 分隔行）原样放进本层
  `「」` → 天然嵌套。
- 媒体消息只复制**类型名**：`图片` / `视频` / `语音` / `文件` / `动画表情` / `红包`；
  分享卡片复制 `微博` 或 `链接`。媒体本体不会跟着引用走。
- 回复别人的消息时，网页版客户端会在正文前加 `@原作者 `；引自己的消息不加（实测 8/8 条）。
  本工具在引用条上给了「发送时 @TA」开关，不需要 @ 时前端传 `quote_mention=false`。
- 本工具：前端只传 `quote_mid`（+ 可选 `quote_mention`），后端 `quoting.compose_reply()` 按库内
  全文拼装，不信任前端转述。引用回复**只支持文字**，图片/文件/视频仍走各自的发送接口（不能同一条发出）。

## 二、图片 / 文件

分两步：**上传拿 fid** → **发送引用 fid**。

### 1. 初始化

```
POST /webim/fileplatform/init.json

extprops={"uploadType":3,"recipientId":9000000000000001}
length=4742
name=photo.png
type=dm_attachment_pic          # 图片；文件用 dm_attachment_default
md5=<文件 md5>
check=<文件 md5>
source=209678993
```

`uploadType`：群聊 = 3，私信 = 1；`recipientId` = gid 或 uid。

响应：

```json
{"fileToken":"token-example-0001","length":1024,"urlTag":1}
```

`length` 是**分片大小（KB）**，不是文件大小——网页版（plupload）把它当作下一阶段每片的大小。

### 2. 分片上传

```
POST /webim/uploadx.json?source=209678993&is_chunk=1
Content-Type: multipart/form-data

source=209678993&filelength=4742&filecheck=&filetoken=token-example-0001
&startloc=0&selectId=9000000000000001&percent=100
&file=@photo.png
```

- 每片按 `startloc` 偏移顺序上传；中间片返回 `{"succ":true}`，**最后一片返回 `{"fid":"fid-example-0001"}`**。
- 分片大小取初始化响应里的 `length`（KB），示例文件会被拆成多片。
- `filecheck` 留空即可（网页版也是空字符串）。

### 3. 发送

```
POST /webim/groupchat/send_message.json

content=分享图片&fids=fid-example-0002&id=9000000000000001&return_detail=1&media_type=1&source=209678993
```

文件的差异只有两处：`type=dm_attachment_default`、`media_type=5`、`content=原始文件名`
（微博按 content 展示文件卡片，所以**不能用临时文件名**）。

## 三、动画表情 / 表情包（media_type=15）

App 里的「动画表情 / 表情包」不是文字短语，而是一条 `media_type=15` 的消息：
`content="[动画表情]"`，图片用 `pids` 指向微博图床，服务端落成 minicard。
网页版前端没有这个发送入口，但服务端接口接受（2026-12 实测）。

### 1. 本机图片上传换 pid（picupload，不是 fileplatform）

```
POST https://picupload.service.weibo.com/interface/pic_upload.php
     ?mime=image%2Fgif&data=base64&url=0&markpos=1&logo=&nick=0
     &marks=1&app=miniblog&cb=<urlencode(callback)>
Content-Type: multipart/form-data; 字段名 pic1
```

响应（前面可能带一段 HTML，从第一个 `{` 开始解析）：

```json
{"code":"A20001","data":{"pics":{
  "pic_2":{"ret":-2},
  "pic_1":{"ret":1,"pid":"<pid>","width":480,"height":480}}}}
```

- GIF 按原始字节上传，帧数与动画保留；PNG / JPEG 也可直接上传。
- WebP / BMP / TIFF 等网页版不认的格式先转 GIF（动图）或 PNG（静图）。
- 响应不返回 URL；预览/原图按 `https://wx1.sinaimg.cn/{orj100|bmiddle|large}/<pid>.gif|jpg` 拼。
- 单图上限按 10MB 处理（实测 2.5MB / 36 帧 GIF 正常）。

### 2. 发送

```
POST /webim/groupchat/send_message.json

content=[动画表情]&id=<gid>&media_type=15&pids=<pid>&return_detail=1
&annotations={"webchat":1,"gif_source":1,"gif_type":3}
```

成功响应就是标准消息：`type=321`、`id`、`mid`、`media_type=15`、`pids`、`pic_infos`
（`original_pic` 是 `wx*.sinaimg.cn/large/<pid>.gif|jpg`）。

### 3. 复用已有表情（不用重新上传）

- 群里任何 `media_type=15` 的历史消息，原始报文里都带 `pids`，可直接拿来发；
- `media_type=9`（t.cn 表情包）的图片在 `url_objects[].object.object.pic_ids`，
  把 `pic_ids[0]` 当 pid 发 `media_type=15` 同样成立（2026-12 实测）。
- 只有本地新图（从没上过微博）才需要走第 1 步上传一次；拿到 pid 后可以反复发。

### 4. Python 网页版实现

| 步骤 | 代码 |
|---|---|
| 上传换 pid | `backend/send.py::upload_sticker_pid`（picupload，GIF 原字节） |
| 发送 | `send_group_sticker`（`media_type=15` + `pids`） |
| 表情包库 | `backend/stickers.py`：远端条目只存 pid + 预览 URL；本机条目存 blob，首次发送时上传并写回 pid |
| HTTP | `GET /api/stickers`、`POST /api/stickers/upload`、`POST /api/stickers/from-message`、`POST /api/send/sticker`、`DELETE /api/stickers/{sid}` |
| 界面 | 表情面板「我的收藏」；消息图片左上角「☆」收藏、悬停「↻ 同款」直接复用 |

### 5. 官方自定义表情收藏（与 App 账号级同步）

这是 **App 账号里的「自定义表情」收藏**，不是本工具自己的表情包库。手机 App 添加后
另一台设备能看到，是因为服务端按账号保存了列表。

```
POST https://api.weibo.cn/2/!/groupchat/update_self_emotion
Content-Type: application/x-www-form-urlencoded
```

公共参数与 App 的 `api.weibo.cn/2/...` 请求一致（`aid`、`from`、`c=iphone`、`ua`、
`v_p`、`v_f`、`wm` 等），另外必须带账号会话：

| 参数 | 说明 |
|---|---|
| `gsid` | App 会话级令牌（不是逐请求签名） |
| `s` | 同一会话的短令牌 |
| `uid` | 当前账号 uid |

**添加**（`act=1`）：把一项加入收藏；已存在会去重并移到列表最前；响应带回**完整列表**。

```
act=1
emotions=[{"gif_type":3,"value":"<pid>","id":0,"type":136,"forbid":false,"price":0}]
```

**删除**（`act=0`）：把收藏**替换**为 `emotions` 里的列表；必须把删除后的**完整列表**
发回去，传空数组即清空。响应只有 `{"result":true}`。

```
act=0
emotions=[ ... 删除后的完整列表 ... ]
```

因为这是整表替换，本工具删除一项时**不是**拿本地缓存重建列表，而是：

1. 先 `act=1` 用**待删除的那一项**当探针，换回服务端当前完整列表
   （已存在的项只会被去重并前置，不改变集合）；
2. 再把这个列表去掉目标项，用 `act=0` 写回。

这样手机端刚新增的收藏不会被覆盖；如果探针那一项已经被手机删掉，第 1 步会把它
加回来、第 2 步又把它去掉，最终仍然是「已删除」。**出站列表用服务端返回的原始条目**，
不经过本地清洗：`type=134` 的 t.cn 表情包和将来新增的未知类型都会原样回传，
不会被下一次整表替换抹掉。

**已知窗口**：第 1、2 步之间（只有一次请求，时长取决于网络）手机端新增的收藏仍会被第 2 步覆盖——这是
整表替换协议的固有限制，接口没有版本号或条件写可用。第 2 步**只发一次、不重试**：
超时或响应丢失时无法知道它是否已经生效，重放旧列表会把期间手机端新增的收藏覆盖掉，
而且调用方还以为成功了。因此写失败一律报「删除没有确认成功」，并提示探针可能把
目标项加回了收藏，让用户刷新列表或去 App 确认。

列表里除了 `type=136` 的图片表情，还可能有 `type=134` 的 t.cn 表情包：

```json
{"gif_type":1,"type":134,"value":"http://t.cn/<占位>",
 "gif_info":{"gif_name":"示例","url":"https://wx1.sinaimg.cn/woriginal/<占位>.gif"}}
```

这些条目**不是 pid，不能按 `media_type=15` 发送**，但删除/回传时必须原样保留；
如果丢掉，下一次 `act=0` 会把它们从账号收藏里删掉。本工具在本地索引中保留它们，
只在界面展示可发送的 pid 条目。

**读取列表**：接口没有独立的只读查询方法。`act=1` 传空数组会清空收藏，不能当查询用。
本工具的「同步」用当前列表里第一条 **pid 表情** 发一次 `act=1`（服务端去重），
从响应换回完整列表；本地没有缓存时先添加一个表情，不能安全拉取。

**「同步」有副作用**：用来换列表的那一项如果已经在手机上删除，会被这次 `act=1`
加回收藏。接口没有只读查询，无法避免，所以界面在同步前会明确提示、并给出探针项。
不能把「同步」当成无副作用的版本检查。

**Python 版会话**：一次操作只读一次 `data/official_session.json`，请求和本地缓存都绑定
同一个 uid；`act=0` 是整表替换，写操作在进程内串行执行（并发删除会互相撤销）。

**上传**：本机文件先走 `picupload.service.weibo.com/interface/pic_upload.php` 换 pid，
再用 `act=1` 加入；实测该 pid 能被官方收藏接口接受，不需要复刻 App 的
`unistore/aliunistore` 分片上传。上传前必须先确认会话存在：否则图片已经传到图床，
用户只看到「失败」。加收藏失败时接口会带 `uploaded: true`，界面分阶段提示。

**凭证与分发**：

- 会话只保存在本机 `data/official_session.json`（`data/` 不进 Git、不进分享包）；
- 文档、日志、接口响应都不回显 `gsid` / `s`；
- 每个账号/设备需要各自的会话；换号后本地缓存按 uid 隔离，不会串数据；
- 这是私有接口，可能随 App 版本变化；失败时不要自动重试写操作，避免重复增删。

## 四、视频

视频走独立的媒体服务，且**必须单独上传封面**，否则网页版卡片一直转圈。

### 1. 初始化

```
POST /webim/2/multimedia/init.json

extprops={"uploadType":3,"recipientId":9000000000000001}
length=22750
name=clip.mp4
type=dm_attachment_video
md5=<md5>&check=<md5>
mediaprops={"raw_md5":"<md5>","video_type":"dm_video","screenshot":0,
            "width":640,"height":360,"duration":3,
            "dm_video_props":{"togid":9000000000000001,"touid":0,"gid":0}}
source=209678993
```

响应带 `auth`（签名串）、`fileToken`（= upload_id）、`length`（分片 KB）等。

### 2. 分片上传（裸 body，不是 multipart）

```
POST https://up.video.weibocdn.com/2/multimedia/upload.json?source=…&filelength=22750
     &filecheck=<md5>&filetoken=<fileToken>&startloc=0&selectId=<gid>&percent=100
     &check=<md5>&sectioncheck=<该片内容的 md5>

X-Up-Auth: <init 返回的 auth>
Content-Type: application/octet-stream

<该片的原始字节>
```

- **`sectioncheck` 必须是这一片内容的 md5**（缺了报
  `Required String parameter 'sectioncheck' is not present`）。
- 最后一片返回 `{"fid":"fid-example-0003","result":"true","media_id":"…"}`。

### 3. 封面（可选但强烈建议）

网页版把视频首帧截成图，走**图片上传**（`fileplatform/init.json`，`dm_attachment_pic`）
拿到一个图片 fid，然后放进发送参数；没有封面时网页版卡片会一直显示加载态。

本工具用 ffmpeg 抽第 1 秒一帧 → JPEG → 按图片上传 → 作为 `video_pic_fid`。

### 4. 发送

```
content=分享视频&fids=<视频 fid>&id=<gid>&return_detail=1&media_type=10
&annotations={"video_pic_fid":"<封面 fid>","webchat":1}
&source=209678993
```

## 五、私信

仅供核对 Python 辅助函数。群聊界面不提供私信入口。

```
POST /webim/2/direct_messages/new.json

text=你好&uid=900000001&is_encoded=0&decodetime=1&extensions={"clientid":"…"}&source=209678993
```

媒体：`fids` + `text=分享图片|文件名|分享视频` + `media_type=1|5|10`，封面放
`extensions={"video_pic_fid":"…"}`（注意群聊叫 `annotations`、私信叫 `extensions`）。

也可以发给自己（`uid` = 自己的 uid），用于回归验证。

**限流**：对方没关注你时，每天只能发 1 条留言消息，超了返回
`{"error":"在对方关注或回复你之前，你每天只能发送一条留言消息"}`。

## 六、撤回

**端点**：`POST https://api.weibo.com/webim/groupchat/recall.json`
**Content-Type**：`application/x-www-form-urlencoded`
**参数**：`gid=<群 id>&mid=<消息 mid>&source=209678993`（网页版不带 `t`）

成功（HTTP 200，`result:true`）：

```json
{"info": {"gid": 1234567890123456, "recall_text": "你撤回了一条消息",
          "id": 5000000000000001, "content_template": "你撤回了一条消息",
          "content_data": "{}"},
 "result": true, "ts": 1796318815}
```

失败（HTTP 仍是 200，`result:false`）：

```json
{"result": false, "request": "/groupchat/recall.json",
 "error_code": 21216, "error": "消息不存在或已被刪除"}
```

失败原因：

- `21216`：消息不存在 / 已删除，或不是自己的消息（服务端校验，别人的撤不了）。
- `recall msg not allowed, over 3 mins!`（网页版按这个字符串提示「无法撤回超过 3 分钟的消息」）：
  普通成员超过 3 分钟不能撤。群主 / 管理员实测可以撤回更早的消息（本项目用群主账号撤过 2 天前的消息）。

撤回之后发生什么：

- 服务端把原消息**就地替换成 344 历史撤回通知**：同一条 `mid`、`content` 变成「你撤回了一条消息」，
  `time` 仍保留发送时间。之后再 `query_messages.json`，拿到的就是这条通知。
- 同时给在线端推 **331** 实时事件（`info.ids` = 原 mid，`info.recall_text` = 「XX 撤回了一条消息」），
  **发送者自己的客户端也会收到**。所以本工具不用为「自己撤回」另造本地广播：既有的 331 链路会
  把原消息标成「已撤回」并写入撤回通知；界面另外做一次乐观标记，不等推送。
- 微博网页端的右键菜单行为与本工具不同。WeiboChatDesk 在提交撤回前会弹出确认框。

## 七、常见问题

1. **发送响应不带 `fids` / `annotations`**：网页版是拿本地状态回填的。如果不补，
   落库后图片没有地址、视频没有封面。实现里用 `_enrich_resp()` 把已知 fid 补进去。
2. **文件卡片用 `content` 当文件名**：上传时用了临时目录里的 `pid-时间戳-name`，
   群友看到的就是这个名字。必须让 `name` / `content` 都是原始文件名。
3. **图片只认 jpg/gif/png/bmp/jpeg/tiff**：HEIC（iPhone 照片）要先转 JPEG。
4. 视频上传以 MP4 为目标，MP4 和 M4V 可直接进入上传流程，其他受支持的格式可能需要 FFmpeg 转换。大小上限为 100 MB。
5. **`media_type` 是字符串**：表单里 `media_type=0` / `1` / `5` / `10`，发成整数不影响，
   但保持和网页版一致更好排查。
6. **不要用 multipart 上传整份大文件**：本工具的后端接收用裸 body（`POST /api/send/upload`），
   避免 Web 框架对单个 part 的大小上限，也方便前端用 XHR 显示进度。

## 八、实现位置

桌面版的消息写入、表情收藏和附件上传分别见 `desktop/core/src/service/write.rs`、`desktop/core/src/service/official.rs` 和 `desktop/core/src/upload.rs`。下表列出 Python 网页版的对应入口。

| 协议步骤 | 代码 |
|---|---|
| 会话 / cookie | `backend/send.py::_session`（`settings.read_cookie`，优先读取配置指定的外部 Cookie 文件） |
| 错误语义 | `_json_or_error`（21301 → `CookieExpiredError`） |
| 图片/文件上传 | `_upload_attachment` + `_upload_chunk` |
| 视频上传 + 封面 | `_upload_video` + `_extract_frame` |
| 动画表情上传 | `upload_sticker_pid`（picupload；GIF 原始字节） |
| 群聊发送 | `send_group_text` / `send_group_media` / `send_group_sticker` |
| 表情包库 | `backend/stickers.py`（远端 pid + 本机 blob；本机首次发送时上传换 pid） |
| 发送后本地归档 | `Pipeline.archive_sent`（解析/入库/媒体/版本失效/失败边界；重复回推 `INSERT OR IGNORE`） |
| 表态 | `send_group_attitude`、`POST /api/attitude` |
| 私信 | `send_dm_text` / `send_dm_media` |
| 撤回 | `recall_group_message`（`_recall_error_text` 负责失败文案） |
| HTTP 入口 | `POST /api/send`、`POST /api/send/upload`、`POST /api/send/sticker`、`GET /api/send/info`、`POST /api/recall`、`/api/stickers*` |
| 界面 | `frontend/index.html#composer` + `app.js` 的「发送消息」段；撤回在消息右上角悬停按钮 |

Python 版发送成功后本地归档失败（写库/解析异常）时，接口仍返回 `ok:true`（上游确实收下了），
同时带 `archived:false` / `archive_pending:true`；Pipeline 会用这条消息的有效 `mid`
留下补抓边界，后续同步会尝试补回。界面显示「已发送（本地归档待补）」，不能
把它当成可重发的发送失败。实时通道与发送归档对同一条消息走 `INSERT OR IGNORE`，
只会广播一次。
