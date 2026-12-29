//! Validate an immutable session and destination before doing any upload or write.
use super::*;
use crate::outbox::{self, Operation, Outcome};
use axum::http::StatusCode;
type Reply = (StatusCode, Value);
fn fail(status: StatusCode, code: &str, reason: &str) -> Reply {
    (status, json!({"error":reason,"code":code}))
}
fn invalid(reason: &str) -> Reply {
    fail(StatusCode::BAD_REQUEST, "invalid", reason)
}
fn string(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .or_else(|| v.as_u64().map(|n| n.to_string()))
        .unwrap_or_default()
}
impl ChatService {
    pub fn write(&self, route: &str, body: &Value, bytes: &[u8]) -> Reply {
        self.dispatch_write(route, body, bytes, outbox::post)
    }
    fn dispatch_write(
        &self,
        route: &str,
        body: &Value,
        bytes: &[u8],
        post: impl FnOnce(Operation, &str, i64, Params) -> (Outcome, Value),
    ) -> Reply {
        let Some(a) = self
            .account
            .as_ref()
            .filter(|_| self.credentials_valid(body))
        else {
            return fail(
                StatusCode::CONFLICT,
                "identity_changed",
                "账号已变更，请重新进入聊天",
            );
        };
        let Some(gid) = integer(&body["gid"]).filter(|g| self.groups.contains(g)) else {
            return fail(StatusCode::FORBIDDEN, "invalid_group", "不在当前群列表中");
        };
        let mid = string(&body["mid"]);
        let lookup = |mid: &str| {
            History::open(&self.db)
                .ok()?
                .by_mids(Some(gid), vec![mid.to_owned()])
                .ok()?
                .pop()
                .map(display)
        };
        let mut form = Params::new();
        let op = match route {
            "send" => {
                let mut content = body["text"].as_str().unwrap_or_default().trim().to_owned();
                if content.is_empty() {
                    return invalid("不能发送空消息");
                }
                let quote = string(&body["quote_mid"]);
                if !quote.is_empty() {
                    let Some(target) = lookup(&quote) else {
                        return invalid("被引用消息未归档或不属于当前群");
                    };
                    if matches!(target["kind"].as_str(), Some("recall" | "system"))
                        || self.recalled(gid, &quote)
                    {
                        return invalid("这条消息不能引用");
                    }
                    let author = if target["sender_id"] == a.uid || body["quote_mention"] == false {
                        ""
                    } else {
                        target["sender_name"].as_str().unwrap_or_default()
                    };
                    let quoted = match crate::message::quote_source(&target) {
                        Some(q) => q,
                        None => return invalid("这条消息不能引用"),
                    };
                    content = match text::compose(&quoted, &content, author) {
                        Ok(v) => v,
                        Err(e) => return invalid(e),
                    }
                }
                form.extend([
                    ("content".into(), content),
                    ("media_type".into(), "0".into()),
                    ("is_encoded".into(), "0".into()),
                    ("setTimeout".into(), "50".into()),
                ]);
                Operation::Send
            }
            "send/sticker" => {
                let Ok(pid) = self.sticker(body) else {
                    return invalid("无法提取或上传表情");
                };
                if !(8..=80).contains(&pid.len()) || !pid.bytes().all(|v| v.is_ascii_alphanumeric())
                {
                    return invalid("表情编号无效");
                }
                form.extend([
                    ("content".into(), "[动画表情]".into()),
                    ("media_type".into(), "15".into()),
                    ("pids".into(), pid),
                    ("return_detail".into(), "1".into()),
                    (
                        "annotations".into(),
                        json!({"webchat":1,"gif_source":1,"gif_type":3}).to_string(),
                    ),
                ]);
                Operation::Send
            }
            "send/upload" => {
                let Some(name) = body["name"]
                    .as_str()
                    .filter(|v| !v.is_empty() && !v.contains(['/', '\\', '\0', '\r', '\n']))
                else {
                    return invalid("文件名无效");
                };
                if bytes.is_empty() || bytes.len() > 100 * 1024 * 1024 {
                    return invalid("附件为空或超过限制");
                }
                let ext = name
                    .rsplit('.')
                    .next()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let kind = body["kind"].as_str().unwrap_or("auto");
                let image = kind == "image"
                    || kind == "auto"
                        && matches!(
                            ext.as_str(),
                            "jpg"
                                | "jpeg"
                                | "png"
                                | "gif"
                                | "webp"
                                | "bmp"
                                | "heic"
                                | "heif"
                                | "avif"
                        );
                let video = kind == "video"
                    || kind == "auto"
                        && matches!(ext.as_str(), "mp4" | "m4v" | "mov" | "mkv" | "webm");
                let Ok(temp) = tempfile::tempdir() else {
                    return invalid("无法创建临时目录");
                };
                let path = temp.path().join("payload");
                if fs::write(&path, bytes).is_err() {
                    return invalid("无法写入临时文件");
                }
                if image && bytes.len() > 25 * 1024 * 1024 {
                    return invalid("图片超过 25 MB");
                }
                let mut path = path;
                let mut display = name.to_owned();
                if video && !matches!(ext.as_str(), "mp4" | "m4v") {
                    let mp4 = temp.path().join("video.mp4");
                    if media::convert(&path, &mp4, true).is_err() {
                        return invalid("视频转换失败");
                    }
                    path = mp4;
                    display = format!("{}.mp4", name.rsplit_once('.').map(|x| x.0).unwrap_or(name));
                } else if image && !matches!(ext.as_str(), "jpg" | "jpeg" | "png" | "gif") {
                    let converted = temp.path().join("photo.jpg");
                    if media::jpeg(&path, &converted).is_err() {
                        return invalid("图片转换失败");
                    }
                    path = converted;
                    display = format!("{}.jpg", name.rsplit_once('.').map(|x| x.0).unwrap_or(name));
                }
                let props = if video {
                    match probe(&path) {
                        Some(p) if p.2 <= 301 => Some(p),
                        _ => return invalid("视频无法读取或超过五分钟"),
                    }
                } else {
                    None
                };
                let fid = match crate::upload::upload(&a.cookie, gid, &path, &display, image, props)
                {
                    Ok(fid) => fid,
                    Err(e) => return invalid(e),
                };
                if video {
                    let cover = temp.path().join("cover.jpg");
                    let mut annotation = json!({"webchat":1});
                    if media::convert(&path, &cover, false).is_ok() {
                        if let Ok(id) =
                            crate::upload::upload(&a.cookie, gid, &cover, "cover.jpg", true, None)
                        {
                            annotation["video_pic_fid"] = json!(id)
                        }
                    }
                    form.insert("annotations".into(), annotation.to_string());
                }
                let (content, media) = if video {
                    ("分享视频", "10")
                } else if image {
                    ("分享图片", "1")
                } else {
                    (name, "5")
                };
                form.extend([
                    ("content".into(), content.into()),
                    ("media_type".into(), media.into()),
                    ("fids".into(), fid),
                    ("return_detail".into(), "1".into()),
                ]);
                Operation::Send
            }
            "recall" | "attitude" => {
                if mid.is_empty() || !mid.bytes().all(|v| v.is_ascii_digit()) {
                    return invalid("消息编号无效");
                }
                let Some(original) = lookup(&mid) else {
                    return invalid("未在当前群找到此消息");
                };
                form.insert("mid".into(), mid.clone());
                if route == "recall" {
                    if original["sender_id"] != a.uid {
                        return fail(StatusCode::FORBIDDEN, "not_owner", "只能撤回自己发的消息");
                    }
                    Operation::Recall
                } else {
                    let name = string(&body["attitude"]);
                    let typ = integer(&body["type"]).unwrap_or(1);
                    if name.trim().is_empty() || !matches!(typ, 1 | 2) {
                        return invalid("表态参数无效");
                    }
                    form.insert("type".into(), typ.to_string());
                    form.insert("attitude".into(), name);
                    Operation::Attitude
                }
            }
            _ => return invalid("不支持的操作"),
        };
        let (outcome, mut data) = post(op, &a.cookie, gid, form.clone());
        match outcome {
            Outcome::Expired => {
                a.state("expired");
                return fail(
                    StatusCode::UNAUTHORIZED,
                    "cookie_expired",
                    "登录过期，请重新扫码",
                );
            }
            Outcome::Rejected => {
                return fail(StatusCode::BAD_GATEWAY, "rejected", "微博拒绝了这次操作")
            }
            Outcome::Unconfirmed => {
                return fail(
                    StatusCode::BAD_GATEWAY,
                    "send_unconfirmed",
                    "发送结果未确认，请先在群内核对再决定是否重发。",
                )
            }
            Outcome::Accepted => {}
        }
        if op != Operation::Send {
            return (
                StatusCode::OK,
                json!({"ok":true,"gid":gid,"mid":mid,"result":data["result"],"attitude":body["attitude"],"type":body["type"],"recall_text":data["info"]["recall_text"]}),
            );
        }
        let id = if integer(&data["id"]).is_some_and(|v| v > 0) {
            string(&data["id"])
        } else {
            string(&data["mid"])
        };
        data["id"] = json!(id);
        data["gid"] = json!(gid);
        if data["content"].is_null() {
            data["content"] = json!(form.get("content"))
        }
        if !data["from_user"].is_object() || integer(&data["from_user"]["id"]).is_none() {
            data["from_user"] = json!({"id":a.uid,"screen_name":a.name})
        }
        if !data["time"].is_i64() {
            data["time"] = json!(now())
        }
        if data["media_type"].is_null() {
            data["media_type"] = json!(form.get("media_type"))
        }
        if let Some(fid) = form.get("fids") {
            data["fids"] = json!([fid])
        }
        let _ = a.ingest(gid, &[data]);
        let item = lookup(&id);
        if item.is_none() {
            a.synchronize()
        }
        (
            StatusCode::OK,
            json!({"ok":true,"mid":id,"item":item,"archived":item.is_some(),"archive_pending":item.is_none(),"archive_error":null}),
        )
    }
    pub(super) fn recalled(&self, gid: i64, mid: &str) -> bool {
        History::open(&self.db).and_then(|h|h.0.query_row("SELECT EXISTS(SELECT 1 FROM messages m,json_each(CASE WHEN json_valid(recall_mids) THEN recall_mids ELSE '[]' END) j WHERE gid=? AND msg_type=331 AND CAST(j.value AS TEXT)=?)",params![gid,mid],|r|r.get(0))).unwrap_or(true)
    }
}
fn probe(path: &Path) -> Option<(i64, i64, i64)> {
    let output = media::ffmpeg().ok()?.arg("-i").arg(path).output().ok()?;
    let info = String::from_utf8_lossy(&output.stderr);
    let time = regex::Regex::new(r"Duration: (\d+):(\d+):(\d+)")
        .ok()?
        .captures(&info)?;
    let size = regex::Regex::new(r"Video:[^\n]*? (\d{2,5})x(\d{2,5})")
        .ok()?
        .captures(&info)?;
    let sec = time[1].parse::<i64>().ok()? * 3600
        + time[2].parse::<i64>().ok()? * 60
        + time[3].parse::<i64>().ok()?;
    Some((size[1].parse().ok()?, size[2].parse().ok()?, sec.max(1)))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn session(home: &Path, uid: i64) -> ChatService {
        ChatService::enter(home,json!({"action":"enter","uid":uid.to_string(),"name":"甲","cookie":"private-fake-ticket","picked":[{"id":"101","name":"一群","owner":uid}],"joined":[{"id":"101","name":"一群"},{"id":"102","name":"二群"}]}),tokio::sync::broadcast::channel(32).0).unwrap()
    }
    #[test]
    fn shared_download_and_storage_cleanup() {
        use std::sync::atomic::{AtomicUsize,Ordering};
        for order in 0..3 {
            let tmp = tempfile::tempdir().unwrap();
            let d = session(tmp.path(), 77);
            let a = d.account.as_ref().unwrap();
            let row=json!({"id":"69","gid":101,"time":1700011113,"media_type":1,"fids":["1234567"],"content":"pic"});
            a.ingest(101,&[row]).unwrap();
            let url="https://upload.api.weibo.com/2/mss/msget?fid=1234567&source=209678993&imageType=origin";
            let params=Params::from([("u".into(),url.to_owned())]);
            let n=Arc::new(AtomicUsize::new(0));
            let counter=n.clone();
            let mut pic=std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(2,2).write_to(&mut pic,image::ImageFormat::Png).unwrap();
            let bytes=pic.into_inner();
            let payload=bytes.clone();
            assert!(a.flights.mock.set(Box::new(move |u|{
                assert_eq!(u,url);
                counter.fetch_add(1,Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(40));
                Ok((payload.clone(),"image/png".into()))
            })).is_ok());
            let show=||assert_eq!(d.media("proxy",&params,"").unwrap().status(),200);
            let download=||assert!(a.download_one().unwrap());
            match order {
                0=>{show();download()},
                1=>{download();show()},
                _=>std::thread::scope(|s|{
                    s.spawn(download);
                    for _ in 0..6{s.spawn(show);}
                }),
            }
            assert_eq!(n.load(Ordering::SeqCst),1,"order {order}");
            let raw:String=Connection::open(&d.db).unwrap().query_row("SELECT media_local_path FROM messages WHERE mid='69'",[],|r|r.get(0)).unwrap();
            let media=a.root.join("media").join(raw);
            assert_eq!(fs::read(&media).unwrap(),bytes);
            let cache=a.root.join("cache/native");
            // 与归档原件同内容的缓存副本（可清理）；无归档原件的未知文件（待确认，保留）
            let disposable=cache.join("a".repeat(64));
            let keep=cache.join("private.txt");
            media::save(&disposable,&bytes).unwrap();
            media::save(&keep,b"keep").unwrap();
            let info=d.api("storage/usage",Params::new(),Value::Null).unwrap();
            assert!(info["reclaim"].as_u64().unwrap()>=bytes.len() as u64);
            if order==0 {assert_eq!(info["shared"],bytes.len() as u64);}
            let plan_id=info["plan_id"].as_str().unwrap().to_string();
            let clean=|sess:&str,plan:&str|d.api("storage/clean",Params::new(),json!({"confirm":true,"sess":sess,"plan_id":plan}));
            assert!(clean("wrong",&plan_id).is_err());
            assert!(disposable.exists());
            let in_use=a.flights.get(&"a".repeat(64));
            let guard=in_use.lock().unwrap();
            let busy=clean(&a.cred,&plan_id).unwrap();
            assert!(busy["skipped"].as_u64().unwrap()>=1);
            assert!(disposable.exists());
            drop(guard);
            // 清理计划确认即失效：重新统计后再确认
            assert!(clean(&a.cred,&plan_id).is_err());
            let info=d.api("storage/usage",Params::new(),Value::Null).unwrap();
            let plan_id=info["plan_id"].as_str().unwrap().to_string();
            let result=clean(&a.cred,&plan_id).unwrap();
            assert!(result["freed"].as_u64().unwrap()>=bytes.len() as u64);
            assert!(!disposable.exists());
            assert!(keep.exists());
            assert_eq!(fs::read(&media).unwrap(),bytes);
            show();
            assert_eq!(n.load(Ordering::SeqCst),1);
        }
    }
    #[test]
    fn account_history_reopen_and_identity() {
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let boot = d.api("bootstrap", Params::new(), Value::Null).unwrap();
        assert_eq!(boot["demo"], false);
        assert_eq!(boot["send"]["own_uid"], 77);
        assert!(!boot.to_string().contains("private-fake"));
        let row = json!({"type":"groupchat","sub_type":321,"info":{"gid":101,"id":"9007199254740993","from_user":{"id":88,"screen_name":"乙"},"time":1700000000,"content":"跨群测试正文"}});
        assert_eq!(a.ingest(101, &[row.clone()]).unwrap().len(), 1);
        assert_eq!(a.ingest(101, &[row.clone()]).unwrap().len(), 0);
        assert!(a.ingest(102, &[row]).is_err());
        let bad = |_, _: &str, _, _| panic!("unexpected network");
        let mut body =
            json!({"gid":101,"text":"新回复","sess":a.cred,"quote_mid":"9007199254740993"});
        let (status, result) = d.dispatch_write("send", &body, &[], |op, cookie, gid, form| {
            assert_eq!(op, Operation::Send);
            assert_eq!(cookie, "private-fake-ticket");
            assert_eq!(gid, 101);
            assert!(form["content"].contains("@乙 新回复"));
            (
                Outcome::Accepted,
                json!({"id":"9007199254740994","time":1700000001}),
            )
        });
        assert_eq!(status, StatusCode::OK);
        assert_eq!(result["archived"], true);
        assert_eq!(result["item"]["sender_id"], 77);
        body["mid"] = json!("9007199254740993");
        assert_eq!(
            d.dispatch_write("recall", &body, &[], bad).0,
            StatusCode::FORBIDDEN
        );
        let other = session(tmp.path(), 78);
        assert_eq!(
            other.dispatch_write("send", &body, &[], bad).0,
            StatusCode::CONFLICT
        );
        assert_eq!(
            other.api("messages", Params::new(), Value::Null).unwrap()["items"],
            json!([])
        );
        drop(d);
        let again = session(tmp.path(), 77);
        assert_eq!(
            again.dispatch_write("send", &body, &[], bad).0,
            StatusCode::CONFLICT
        );
        assert_eq!(
            again.api("messages", Params::new(), Value::Null).unwrap()["items"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        for name in ["messages.db", "config.json", "read.db"] {
            let bytes = fs::read(tmp.path().join("account-77").join(name)).unwrap();
            assert!(!String::from_utf8_lossy(&bytes).contains("private-fake"))
        }
    }
    #[test]
    fn local_collections_and_scope() {
        use axum::http::Method;
        let home = tempfile::tempdir().unwrap();
        let d = session(home.path(), 12345);
        let mut bytes = std::io::Cursor::new(vec![]);
        image::RgbImage::new(4, 5)
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        for group in ["stickers", "favorites"] {
            for _ in 0..2 {
                d.collection(
                    Method::POST,
                    &format!("{group}/upload"),
                    &Params::new(),
                    bytes.get_ref(),
                )
                .unwrap();
            }
            let path = home
                .path()
                .join("account-12345")
                .join(group)
                .join("index.json");
            let data: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            let rows = data["items"].as_array().unwrap();
            assert_eq!(rows.len(), 1);
            let id = rows[0]["id"].as_str().unwrap();
            let res = d
                .collection(
                    Method::GET,
                    &format!("{group}/{id}/raw"),
                    &Params::new(),
                    &[],
                )
                .unwrap();
            assert_eq!(res.headers()["content-type"], "image/png");
            assert!(d
                .collection(
                    Method::POST,
                    &format!("{group}/upload"),
                    &Params::new(),
                    b"invalid"
                )
                .is_err());
            d.collection(
                Method::DELETE,
                &format!("{group}/{id}"),
                &Params::new(),
                &[],
            )
            .unwrap();
            assert!(d
                .collection(
                    Method::GET,
                    &format!("{group}/{id}/raw"),
                    &Params::new(),
                    &[]
                )
                .is_err());
        }
        let cfg = d
            .api("groups/settings", Params::new(), Value::Null)
            .unwrap();
        let body = json!({"base_revision":cfg["revision"],"gids":[102]});
        let changed = d
            .api("groups/settings", Params::new(), body.clone())
            .unwrap();
        assert_eq!(changed["pending_restart"], true);
        assert!(d.api("groups/settings", Params::new(), body).is_err());
        assert!(d
            .api(
                "messages",
                Params::from([("gid".into(), "102".into())]),
                Value::Null
            )
            .is_err());
    }
    #[test]
    fn file_settings_defer_and_resume() {
        let home = tempfile::tempdir().unwrap();
        let d = session(home.path(), 77);
        let a = d.account.as_ref().unwrap();
        let row = json!({"id":"69","gid":101,"time":1700011113,"media_type":5,"fids":["doc"],"content":"附件.pdf"});
        let incoming = a.ingest(101, &[row]).unwrap();
        #[cfg(windows)]
        assert_eq!(incoming[0]["file"]["file_mid"],"69");
        let cfg = json!({"auto":false,"limit":5,"click":"save"});
        d.api("files/settings", Params::new(), cfg.clone()).unwrap();
        let conn = Connection::open(&d.db).unwrap();
        assert_eq!(media::file_settings(&conn),cfg);
        conn.execute("UPDATE media_files SET orig_url='invalid-url' WHERE fid='doc'",[]).unwrap();
        assert!(a.download_one().unwrap());
        let status = || conn.query_row("SELECT status,attempts FROM media_files WHERE fid='doc'",[],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).unwrap();
        assert_eq!(status(),("deferred".into(),0));
        assert!(!a.download_one().unwrap());
        assert!(d.api("files/settings",Params::new(),json!({"auto":true,"limit":0,"click":"open"})).is_err());
        assert_eq!(media::file_settings(&conn),cfg);
        d.api("files/settings",Params::new(),json!({"auto":true,"limit":5,"click":"open"})).unwrap();
        assert_eq!(status(),("pending".into(),0));
    }
    #[test]
    fn recall_and_attachment() {
        let home = tempfile::tempdir().unwrap();
        let d = session(home.path(), 77);
        let a = d.account.as_ref().unwrap();
        let rows = json!([{"id":"67","gid":101,"time":1700011111,"from_user":{"id":77,"screen_name":"原作者"},"content":"已发正文"},
 {"type":"groupchat","sub_type":331,"info":{"gid":101,"id":"68","ids":["67"],"time":1700011112,"recall_sender_name":"管理员"}},
 {"id":"69","gid":101,"time":1700011113,"media_type":5,"fids":["attachment"],"content":"附件.pdf"}]);
        a.ingest(101, rows.as_array().unwrap()).unwrap();
        let path = a.root.join("media/file.pdf");
        media::save(&path, b"0123456789").unwrap();
        Connection::open(&d.db)
            .unwrap()
            .execute(
                "UPDATE messages SET media_local_path=? WHERE mid='69'",
                [path.to_string_lossy()],
            )
            .unwrap();
        let list = d.api("messages", Params::new(), Value::Null).unwrap();
        assert_eq!(list["items"][0]["recalled"], true);
        assert_eq!(list["items"][0]["recalled_by"], "管理员");
        assert_eq!(list["items"][1]["system_text"], "原作者 的一条消息被撤回");
        assert_eq!(list["items"][2]["file"]["local"], true);
        let query = Params::from([("fid".into(), "attachment".into())]);
        let partial = d.media("media", &query, "bytes=2-5").unwrap();
        assert_eq!(partial.headers()["content-range"], "bytes 2-5/10");
        assert_eq!(d.media("media", &query, "bytes=10-").unwrap().status(), 416);
        assert!(d.open_file("/media/../config.json").is_err());
    }
    #[test]
    fn official_mismatch_prevents_upload() {
        use axum::http::Method;
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 12345);
        let session = json!({"uid":"12345","gsid":"mock_session_123456789","s":"fake"});
        d.official(
            Method::POST,
            "official-stickers/session",
            &Params::new(),
            &serde_json::to_vec(&session).unwrap(),
        )
        .unwrap();
        let list = d
            .official(Method::GET, "official-stickers", &Params::new(), &[])
            .unwrap();
        assert_eq!(list["configured"], true);
        assert!(!list.to_string().contains("mock_session"));
        assert!(d
            .official(
                Method::POST,
                "official-stickers/upload",
                &Params::from([("expect_uid".into(), "67890".into())]),
                b"invalid"
            )
            .is_err());
    }
    #[test]
    fn invalid_session_does_not_create_files() {
        let tmp = tempfile::tempdir().unwrap();
        for uid in ["../test", "0", "-1"] {
            assert!(ChatService::enter(
                tmp.path(),
                json!({"uid":uid,"action":"enter","cookie":"test","picked":[{"id":1}]}),
                tokio::sync::broadcast::channel(8).0
            )
            .is_err());
        }
        assert_eq!(tmp.path().read_dir().unwrap().count(), 0)
    }
}
