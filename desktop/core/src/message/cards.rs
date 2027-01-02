use super::*;

static OID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9]{1,6}:[0-9]{6,25}$").unwrap());
static FID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[?&]fid=([0-9]{1,6}:[0-9]{6,25})").unwrap());
static SMALL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(sinaimg\.cn/)(orj[0-9]+|thumbnail|bmiddle|small)").unwrap());
fn first<'a>(items: &[&'a Value]) -> &'a str {
    items
        .iter()
        .map(|v| s(v))
        .find(|v| !v.is_empty())
        .unwrap_or_default()
}
fn cut(v: &str, max: usize) -> String {
    v.chars().take(max).collect()
}
fn share(url: &str) -> String {
    if url
        .get(..7)
        .is_some_and(|v| v.eq_ignore_ascii_case("http://"))
        && !url
            .chars()
            .any(|c| c.is_whitespace() || c.is_ascii_control() || c == '\\')
    {
        let host = url[7..]
            .split(['/', '?', '#'])
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        if matches!(
            host.as_str(),
            "weibo.com"
                | "www.weibo.com"
                | "weibo.cn"
                | "m.weibo.cn"
                | "video.weibo.com"
                | "h5.video.weibo.com"
                | "t.cn"
        ) {
            return format!("https://{}", &url[7..]);
        }
    }
    url.into()
}
fn duration(v: &Value) -> f64 {
    v.as_f64()
        .or_else(|| s(v).parse().ok())
        .filter(|v| v.is_finite())
        .unwrap_or_default()
}
fn cover(v: &Value) -> Option<String> {
    let u = first(&[v, &v["url"]]).trim();
    if u.starts_with("http://") || u.starts_with("https://") {
        Some(u.into())
    } else if v.is_string() && u.len() >= 10 && u.bytes().all(|b| b.is_ascii_alphanumeric()) {
        Some(format!("https://wx1.sinaimg.cn/large/{u}.jpg"))
    } else {
        None
    }
}
fn page_video(p: &Value) -> Option<Value> {
    if !s(&p["object_type"]).eq_ignore_ascii_case("video") {
        return None;
    }
    let m = &p["media_info"];
    let h5 = first(&[&m["h5_url"], &p["page_url"]]).trim();
    let mut oid = s(&p["object_id"]).trim().to_string();
    if !OID.is_match(&oid) {
        let mid = if string(&m["media_id"]).is_empty() {
            string(&p["page_id"])
        } else {
            string(&m["media_id"])
        };
        oid = format!("1034:{}", mid.trim());
        if !OID.is_match(&oid) {
            oid = FID.captures(h5)?[1].to_string()
        }
    }
    let pic = [&p["big_pic_info"], &m["big_pic_info"]]
        .into_iter()
        .find_map(|b| {
            ["pic_middle", "pic_big", "pic_small"]
                .into_iter()
                .find_map(|k| cover(&b[k]))
        })
        .or_else(|| cover(&p["page_pic"]))
        .unwrap_or_default();
    let title = first(&[
        &m["video_title"],
        &m["kol_title"],
        &p["content1"],
        &m["name"],
    ]);
    let href = if h5.is_empty() {
        format!("https://video.weibo.com/show?fid={oid}")
    } else {
        share(h5)
    };
    Some(
        json!({"oid":oid,"play":format!("/api/video?oid={oid}"),"cover":pic,"duration":duration(if truth(&m["duration"]){&m["duration"]}else{&p["duration"]}),"orientation":first(&[&m["video_orientation"],&p["video_orientation"]]),"title":cut(title.trim(),160),"href":href}),
    )
}
/// status.extend_info.video_summary.video_oid：视频博文离线也能拿到的 oid。
/// 微博博文链接（media_type=14）的 status 常常不带 page_info（只有 PC statuses/show 才有），
/// 但 biz_ids=[230444] 且 extend_info.video_summary.video_oid 就写着视频 oid（1034:...）。
/// 有 oid 就能播（/api/video?oid= 现签），封面 / 时长 / 标题缺省。
fn summary_video(st: &Value) -> Option<Value> {
    let oid = s(&st["extend_info"]["video_summary"]["video_oid"])
        .trim()
        .to_string();
    if !OID.is_match(&oid) {
        return None;
    }
    Some(json!({
        "oid": oid,
        "play": format!("/api/video?oid={oid}"),
        "cover": "", "duration": 0.0, "orientation": "", "title": "",
        "href": format!("https://video.weibo.com/show?fid={oid}")
    }))
}
fn has_video(v: &Value, depth: u8) -> bool {
    depth <= 8 && (v["object_type"] == "video" || children(v).any(|c| has_video(c, depth + 1)))
}
fn video(media: i64, d: &Value, raw: &Value, objects: &Value) -> Value {
    let mut out = json!({"play":"","cover":"","href":"","title":"","note":"视频未保存到本地"});
    if media == 10 {
        let orig = s(&d["media_orig_url"]).trim();
        if orig.starts_with("https://upload.api.weibo.com/") && orig.contains("fid=") {
            out.as_object_mut().unwrap().remove("note");
            out["play"] = json!(format!("/api/video?u={}", escape(orig)));
            if let Some(fid) = find(raw, "video_pic_fid", 0).filter(|v| truth(v)) {
                let source = SOURCE
                    .captures(orig)
                    .map(|c| c[1].to_string())
                    .unwrap_or_else(|| "209678993".into());
                out["cover"] = json!(proxy(&format!(
                    "https://upload.api.weibo.com/2/mss/msget?fid={}&source={source}",
                    string(fid)
                )));
            }
        }
        return out;
    }
    for o in objects.as_array().into_iter().flatten() {
        let ob = &o["object"];
        let i = &ob["object"];
        let info = &o["info"];
        let oid = first(&[&i["id"], &ob["object_id"], &o["object_id"]]).trim();
        if !s(&ob["object_type"]).eq_ignore_ascii_case("video") || !OID.is_match(oid) {
            continue;
        }
        let href = first(&[
            &i["target_url"],
            &i["links"]["url"],
            &info["url_long"],
            &o["url_ori"],
        ]);
        let mut pic = SMALL
            .replace_all(s(&i["image"]["url"]), "${1}large")
            .into_owned();
        if pic.is_empty() && truth(&i["video_cover"]) {
            pic = format!(
                "https://wx1.sinaimg.cn/large/{}.jpg",
                string(&i["video_cover"])
            )
        }
        return json!({"oid":oid,"play":format!("/api/video?oid={oid}"),"cover":proxy(&pic),"href":share(href.trim()),"title":cut(first(&[&i["display_name"],&info["title"]]).trim(),160),"duration":duration(&i["duration"]),"orientation":s(&i["video_orientation"]),"note":""});
    }
    let t = s(&d["text"]).trim();
    let href = objects
        .as_array()
        .into_iter()
        .flatten()
        .map(|o| s(&o["info"]["url_long"]).trim())
        .chain(std::iter::once(t).filter(|t| !t.contains(char::is_whitespace)))
        .find(|u| u.starts_with("https://") || u.starts_with("http://"))
        .unwrap_or_default();
    if !href.is_empty() {
        out["href"] = json!(share(href));
        out["note"] = json!("")
    }
    let title = find(raw, "push_content", 0)
        .map(s)
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(t);
    out["title"] = json!(cut(
        title.strip_prefix("[链接]").unwrap_or(title).trim(),
        160
    ));
    out
}
fn truth(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}
pub(crate) fn clean(t: &str) -> String {
    static RULES: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        [
            (r"(?i)<br\s*/?>", "\n"),
            (r#"(?is)<span class="expand">.*?</span>"#, ""),
            (r"<[^>]+>", ""),
        ]
        .into_iter()
        .map(|(r, v)| (Regex::new(r).unwrap(), v))
        .collect()
    });
    static ENTITY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"&(#(?:[xX][a-fA-F0-9]+|[0-9]+);?|[a-zA-Z0-9]{1,32};?)").unwrap()
    });
    static TABLE: LazyLock<Value> =
        LazyLock::new(|| serde_json::from_str(include_str!("entities.json")).unwrap());
    static SPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]+").unwrap());
    let mut t = t.to_owned();
    for (rule, repl) in RULES.iter() {
        t = rule.replace_all(&t, *repl).into_owned()
    }
    let t = ENTITY.replace_all(&t, |c: &regex::Captures| {
        let k = &c[1];
        if let Some(n) = k.strip_prefix('#') {
            let n = n.trim_end_matches(';');
            let code = if n.starts_with(['x', 'X']) {
                u32::from_str_radix(&n[1..], 16)
            } else {
                n.parse()
            };
            return code
                .ok()
                .and_then(char::from_u32)
                .filter(|v| *v != '\0')
                .unwrap_or('�')
                .to_string();
        }
        TABLE[k].as_str().unwrap_or(&c[0]).to_string()
    });
    SPACE
        .replace_all(&t.replace(['\u{200b}', '\u{200c}', '\u{200d}'], ""), " ")
        .lines()
        .map(str::trim)
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_owned()
}
fn digits(t: &str) -> bool {
    !t.is_empty() && t.bytes().all(|b| b.is_ascii_digit())
}
/// 数字 mid → base62 bid（按 7 位十进制一段从右往左转 4 位 base62，最高段不补零）。
pub(crate) fn mid_to_bid(mid: &str) -> String {
    if !digits(mid) {
        return String::new();
    }
    let mut out = String::new();
    let mut rest = mid;
    while !rest.is_empty() {
        let cut = rest.len().saturating_sub(7);
        let (left, chunk) = rest.split_at(cut);
        let mut n: u64 = chunk.parse().unwrap_or(0);
        let mut part = String::new();
        while n > 0 {
            part.insert(
                0,
                b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"[(n % 62) as usize]
                    as char,
            );
            n /= 62;
        }
        if !left.is_empty() {
            while part.len() < 4 {
                part.insert(0, '0');
            }
        }
        out = part + &out;
        rest = left;
    }
    out
}
/// 正文 HTML 里的内联链接：`<a href="https://...">文字</a>`。
/// `clean()` 会把标签剥掉，只留下「Steed的围脖的微博视频」这种纯文本；官方网页版这里是
/// 可点的蓝色链接（视频页 / 话题搜索页 / 外链）。这里把（文字，目标）结构化带出来，
/// 前端按文字匹配后渲染成链接。只收 http/https 绝对地址：站内相对链接（如 /n/xxx 提及）
/// 前端已有 @mention 处理，不重复收；`javascript:` 等一律丢弃。
static ANCHOR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)<a\b([^>]*)>(.*?)</a>").unwrap());
static HREF: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#).unwrap()
});
pub(crate) fn inline_links(html: &str) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for cap in ANCHOR.captures_iter(html) {
        if out.len() >= 8 {
            break;
        }
        let href = HREF
            .captures(&cap[1])
            .map(|c| {
                c.get(1)
                    .or_else(|| c.get(2))
                    .or_else(|| c.get(3))
                    .map(|m| m.as_str())
                    .unwrap_or_default()
                    .to_owned()
            })
            .unwrap_or_default();
        let href = clean(&href);
        let href = href.trim();
        if !href.starts_with("https://") && !href.starts_with("http://") {
            continue;
        }
        let text = clean(&cap[2])
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if text.is_empty() || text.chars().count() > 160 {
            continue;
        }
        let href = share(href);
        if out
            .iter()
            .any(|v| s(&v["text"]) == text && s(&v["url"]) == href)
        {
            continue;
        }
        out.push(json!({"text": text, "url": href}));
    }
    out
}
fn status_url(st: &Value) -> String {
    let mut mid = string(&st["mid"]);
    if mid.is_empty() {
        mid = string(&st["idstr"])
    }
    if !digits(&mid) {
        return String::new();
    }
    let uid = string(&st["user"]["id"]);
    if digits(&uid) {
        let mut bid = vec![];
        for (i, chunk) in mid.as_bytes().rchunks(7).enumerate() {
            let mut n = chunk
                .iter()
                .fold(0usize, |a, b| a * 10 + (b - b'0') as usize);
            while n > 0 {
                bid.push(
                    b"0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"[n % 62]
                        as char,
                );
                n /= 62
            }
            if (i + 1) * 7 < mid.len() {
                bid.resize((i + 1) * 4, '0')
            }
        }
        if !bid.is_empty() {
            return format!(
                "https://weibo.com/{uid}/{}",
                bid.into_iter().rev().collect::<String>()
            );
        }
    }
    format!("https://m.weibo.cn/status/{mid}")
}
/// 微博实况照片（博文配图）：usid → /api/video 的 livephoto 播放地址。
/// video.weibo.com/media/play?livephoto=<us.sinaimg.cn/…mov> 免登录，302 到
/// livephoto.us.sinaimg.cn/<usid>.mov（签名 302 时现给）；内容实测 video/mp4（H.264），
/// 浏览器可直接播。usid = status.live_photo_video_data[pid].usid（= 在线 pic_infos[pid].fid）。
fn livephoto_play(usid: &str) -> String {
    let usid = usid.trim();
    if usid.len() < 10 || usid.len() > 80 || !usid.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return String::new();
    }
    format!(
        "/api/video?u={}",
        escape(&format!(
            "https://video.weibo.com/media/play?livephoto={}",
            escape(&format!("https://us.sinaimg.cn/{usid}.mov"))
        ))
    )
}
pub(crate) fn brief(st: &Value) -> Option<Value> {
    brief_depth(st, 0)
}
fn brief_depth(st: &Value, depth: u8) -> Option<Value> {
    let author = s(&st["user"]["screen_name"]);
    let mut raw_html = s(&st["longTextContent"]);
    if clean(&raw_html).is_empty() {
        raw_html = s(&st["text"]);
    }
    let text = clean(&raw_html);
    if text.is_empty() && author.is_empty() {
        return None;
    }
    let links = inline_links(&raw_html);
    let mut pics = vec![];
    for pid in st["pic_ids"].as_array().into_iter().flatten() {
        let pid = string(pid);
        let pid = pid.trim();
        if !pid.is_empty() {
            let mut pic = json!({"thumb":format!("https://wx1.sinaimg.cn/thumbnail/{pid}.jpg"),"large":format!("https://wx1.sinaimg.cn/large/{pid}.jpg")});
            // 实况照片（Live Photo）：live_photo_video_data[pid].usid → /api/video 实况短视频
            let lp = &st["live_photo_video_data"][pid];
            let play = livephoto_play(first(&[&lp["usid_hd"], &lp["usid"]]));
            if !play.is_empty() {
                pic["live"] = json!({"video": play});
            }
            pics.push(pic)
        }
    }
    if pics.is_empty() {
        for p in st["pics"].as_array().into_iter().flatten() {
            let u = first(&[&p["large"]["url"], &p["url"]]);
            if !u.is_empty() {
                pics.push(json!({"thumb":u,"large":u}))
            }
        }
    }
    let video = page_video(&st["page_info"]).or_else(|| summary_video(st));
    let has = video.is_some()
        || int(&st["page_type"]) == 96
        || st["biz_ids"]
            .as_array()
            .is_some_and(|a| a.iter().any(|v| v == 230444));
    let uid = {
        let raw = string(&st["user"]["id"]);
        let raw = raw.trim().to_string();
        if !raw.is_empty() && raw.chars().all(|c| c.is_ascii_digit()) {
            raw
        } else {
            let raw2 = string(&st["user"]["idstr"]);
            let raw2 = raw2.trim().to_string();
            if !raw2.is_empty() && raw2.chars().all(|c| c.is_ascii_digit()) {
                raw2
            } else {
                String::new()
            }
        }
    };
    let author_url = if uid.is_empty() {
        String::new()
    } else {
        format!("https://weibo.com/u/{uid}")
    };
    let mut out = json!({
        "author": author, "author_uid": uid, "author_url": author_url,
        "text": cut(&text, 600), "pics": pics, "video": video, "has_video": has,
        "created": s(&st["created_at"]), "url": status_url(st),
        "truncated": truth(&st["isLongText"]) || truth(&st["truncated"]) || text.ends_with("...")
    });
    if !links.is_empty() {
        out["links"] = json!(links);
    }
    // 转发链：逐层带出 retweeted_status（每层带 author_uid/author_url），前端渲染可点主页用户名
    if depth < 4 {
        if let Some(rt) = brief_depth(&st["retweeted_status"], depth + 1) {
            out["rt"] = rt;
        }
    }
    Some(out)
}
fn walk(v: &Value, depth: u8, fields: &mut [String; 4]) {
    if depth > 5 {
        return;
    }
    for (k, v) in v.as_object().into_iter().flatten() {
        if v.is_object() {
            walk(v, depth + 1, fields);
            continue;
        }
        let t = s(v);
        let i = match k.as_str() {
            "title" | "content_title" | "page_title" | "name" => 0,
            "description" | "desc" | "summary" => 1,
            "thumbnail_pic" | "pic" | "thumbnail" | "original_pic" | "image_url"
            | "cover_image" => 2,
            "url" | "stream_url" | "page_url" | "link" if t.starts_with("http") => 3,
            _ => continue,
        };
        if fields[i].is_empty() {
            fields[i] = t.to_owned()
        }
    }
}
fn is_weibo_search_url(u: &str) -> bool {
    reqwest::Url::parse(u).ok().is_some_and(|url| {
        url.host_str()
            .is_some_and(|h| h.eq_ignore_ascii_case("s.weibo.com"))
            && url
                .query_pairs()
                .any(|(k, v)| k == "q" && !v.trim().is_empty())
    })
}
fn query_param(u: &str, name: &str) -> Option<String> {
    let url = reqwest::Url::parse(u).ok()?;
    url.query_pairs()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.trim().to_string())
        .filter(|v| !v.is_empty())
}
/// 链接里的搜索词：`?q=…`；applink 包装（`?url=sinaweibo://searchall?…&q=…`）往里再解一层。
fn search_query(u: &str) -> Option<String> {
    if let Some(q) = query_param(u, "q") {
        return Some(q);
    }
    query_param(&query_param(u, "url")?, "q")
}
/// 微博「搜索」/「智搜」分享卡片：展示搜索词 + 摘要，点击打开 s.weibo.com 搜索结果。
fn search_card(o: &Value, info: &Value) -> Option<Value> {
    let outer = &o["object"];
    let inner = &outer["object"];
    let links = &inner["links"];
    // 微博智搜（object_type=ai_summary）：display_name/title_main 是搜索词，summary 是 AI
    // 摘要，链接只有 sinaweibo://searchall 的 applink。不认它就会掉进通用网页分支：
    // title/description 都是空的，卡片只剩摘要正文、没有搜索词。
    let ai_summary = s(&outer["object_type"]).eq_ignore_ascii_case("ai_summary")
        || s(&inner["object_type"]).eq_ignore_ascii_case("ai_summary");
    let mut is_search = ai_summary
        || inner["action"]
            .as_array()
            .is_some_and(|a| a.iter().any(|x| s(x).eq_ignore_ascii_case("search")));
    if !is_search {
        for a in outer["actions"].as_array().into_iter().flatten() {
            let scheme = s(&a["params"]["scheme"]);
            if s(&a["name"]) == "搜索"
                || scheme.contains("searchall")
                || scheme.contains("s.weibo.com")
            {
                is_search = true;
                break;
            }
        }
    }
    let targets: Vec<String> = [
        &inner["target_url"],
        &links["url"],
        &inner["url"],
        &info["url_long"],
        &o["url_ori"],
    ]
    .into_iter()
    .map(|v| s(v).trim().to_string())
    .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
    .collect();
    if !is_search && !targets.iter().any(|u| is_weibo_search_url(u)) {
        return None;
    }
    let search_url = targets
        .iter()
        .find(|u| is_weibo_search_url(u))
        .cloned()
        .unwrap_or_default();
    let mut query = first(&[
        &inner["display_name"],
        &links["display_name"],
        &inner["title_main"],
        &outer["display_name"],
    ])
    .trim()
    .to_string();
    if query.is_empty() {
        for u in std::iter::once(search_url.as_str())
            .filter(|u| !u.is_empty())
            .chain(targets.iter().map(String::as_str))
        {
            if let Some(q) = search_query(u) {
                query = q;
                break;
            }
        }
    }
    if query.is_empty() {
        return None;
    }
    let search_url = if search_url.is_empty() {
        // 智搜的链接只带 sinaweibo:// 的 applink；给一个浏览器能打开的智搜搜索页
        let base = if ai_summary {
            "https://s.weibo.com/aisearch"
        } else {
            "https://s.weibo.com/weibo"
        };
        let mut u = reqwest::Url::parse(base).ok()?;
        u.query_pairs_mut().append_pair("q", &query);
        u.to_string()
    } else {
        search_url
    };
    let summary = first(&[&inner["summary"], &outer["summary"]])
        .trim()
        .to_string();
    let desc = if summary == query {
        String::new()
    } else {
        summary
    };
    Some(json!({
        "url": share(&search_url),
        "title": cut(&query, 200),
        "desc": cut(&desc, 300),
        "pic": "",
        "kind": "search",
        "query": cut(&query, 200)
    }))
}
fn article_card(o: &Value, info: &Value) -> Option<Value> {
    // 微博头条文章（object.object.object_type == "article"）：标题 / 发布时间 / 作者 /
    // 摘要（summary 或 article_summary，可能为空）/ 封面，离线字段直接提取（与 Python 同口径）
    let outer = &o["object"];
    let inner = &outer["object"];
    let is_article = s(&outer["object_type"]).trim().eq_ignore_ascii_case("article")
        || s(&inner["object_type"]).trim().eq_ignore_ascii_case("article");
    if !is_article {
        return None;
    }
    let title = first(&[&inner["display_name"], &inner["title"]]).trim().to_owned();
    if title.is_empty() {
        return None;
    }
    let desc = first(&[&inner["summary"], &inner["article_summary"]]).trim().to_owned();
    let author = &inner["author"];
    let author_name = first(&[&author["display_name"], &author["screen_name"]]).trim().to_owned();
    let raw_uid = string(&author["id"]);
    let raw_uid = raw_uid.trim();
    let author_uid = if !raw_uid.is_empty() && raw_uid.chars().all(|c| c.is_ascii_digit()) {
        raw_uid.to_string()
    } else {
        String::new()
    };
    let author_url = if author_uid.is_empty() {
        String::new()
    } else {
        format!("https://weibo.com/u/{author_uid}")
    };
    let mut pic = s(&inner["image"]["url"]).trim().to_owned();
    if pic.is_empty() {
        pic = s(&inner["full_image"]["url"]).trim().to_owned();
    }
    let mut url = s(&inner["url"]).trim().to_owned();
    let low = url.to_ascii_lowercase();
    if !low.starts_with("http://") && !low.starts_with("https://") {
        url = first(&[&info["url_long"], &o["url_ori"]]).trim().to_owned();
    }
    Some(json!({
        "url": share(&url),
        "title": cut(&title, 200),
        "desc": cut(&desc, 500),
        "pic": pic,
        "kind": "article",
        "author": author_name,
        "author_uid": author_uid,
        "author_url": author_url,
        "created": s(&inner["create_at"]).trim(),
    }))
}
fn card(o: &Value) -> Option<Value> {
    let info = &o["info"];
    let mut url = share(s(&o["url_ori"]));
    let long = share(s(&info["url_long"]));
    let low = url.to_ascii_lowercase();
    if (url.is_empty() || low.starts_with("https://t.cn/") || low.starts_with("http://t.cn/"))
        && ["http://", "https://"]
            .iter()
            .any(|p| long.to_ascii_lowercase().starts_with(p))
    {
        url = long
    }
    if url.is_empty() {
        url = share(s(&info["url_short"]))
    }
    let st = &o["status"];
    let mut card = if let Some(mut b) = brief(st) {
        b["url"] = json!(url);
        b["title"] = b["author"].clone();
        b["desc"] = b["text"].take();
        b.as_object_mut()?.remove("text");
        b["pic"] = json!(s(&b["pics"][0]["large"]));
        b["kind"] = json!("weibo");
        if let Some(rt) = brief(&st["retweeted_status"]) {
            b["rt"] = rt
        }
        b
    } else if let Some(sc) = search_card(o, info) {
        sc
    } else if let Some(ac) = article_card(o, info) {
        ac
    } else {
        let mut fields = [
            first(&[&info["title"], &info["content_title"]]).into(),
            first(&[&info["description"], &info["desc"], &info["content"]]).into(),
            String::new(),
            url,
        ];
        // 仅取分享对象本身的名称，避免把嵌套作者、图片的 display_name 当成标题。
        let inner = &o["object"]["object"];
        let name = first(&[&inner["title"], &inner["display_name"], &inner["title_main"]]).trim();
        let summary = s(&inner["summary"]).trim();
        if !name.is_empty() && (fields[0].trim().is_empty() || fields[0].trim() == summary) {
            fields[0] = name.to_owned();
        }
        if fields[1].trim().is_empty() && !summary.is_empty() {
            fields[1] = summary.to_owned();
        }
        walk(o, 0, &mut fields);
        let [title, desc, pic, url] = fields;
        if title.is_empty() && desc.is_empty() && url.is_empty() {
            return None;
        }
        json!({"url":share(&url),"title":cut(&title,200),"desc":cut(&desc,300),"pic":pic,"kind":"web"})
    };
    card["platform"] = json!(reqwest::Url::parse(s(&card["url"]))
        .ok()
        .and_then(|u| search::platform(u.host_str()?.trim_start_matches("www.")))
        .unwrap_or_default());
    Some(card)
}
pub(super) fn fill(out: &mut Value, media: i64, d: &Value, raw: &Value, objects: &Value) {
    if media == 13 && search::is_packet(s(&d["raw_json"])) {
        out["kind"] = json!("redpacket");
        return;
    }
    if media == 10
        || media == 13
            && (has_video(objects, 0) || matches!(s(&d["url_objects"]).trim(), "" | "[]" | "{}"))
    {
        out["kind"] = json!("video");
        out["video"] = video(media, d, raw, objects);
        return;
    }
    let cards: Vec<_> = objects
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(card)
        .collect();
    out["kind"] = json!(if media == 15 { "minicard" } else { "card" });
    let count = if media == 15 {
        3
    } else if media != 11 && cards.is_empty() {
        1
    } else {
        0
    };
    out["cards"] = json!(cards);
    if count > 0 {
        out["images"] = json!(parse(&d["pic_infos"])
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| first(&[&p["original_pic"], &p["bmiddle_pic"], &p["thumbnail_pic"]]))
            .filter(|u| u.starts_with("http"))
            .take(count)
            .map(proxy)
            .collect::<Vec<_>>())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_cards_keep_name_and_summary_separate() {
        let mut obj = json!({"info":{"url_long":"https://book.douban.com/subject/123/"},
            "object":{"object":{"display_name":"书名","summary":"副标题 / 作者 / 出版社"}}});
        let c = card(&obj).unwrap();
        assert_eq!(c["title"], "书名");
        assert_eq!(c["desc"], "副标题 / 作者 / 出版社");
        obj["info"]["url_long"] = json!("https://movie.douban.com/subject/123/");
        obj["object"]["object"]["display_name"] = json!("片名");
        assert_eq!(card(&obj).unwrap()["title"], "片名");
        obj["info"]["url_long"] = json!("https://example.org/page");
        assert_eq!(card(&obj).unwrap()["title"], "片名");
        obj["object"]["object"]["display_name"] = json!("");
        assert_eq!(card(&obj).unwrap()["title"], "");
    }

    #[test]
    fn inline_links_keep_video_topic_and_skip_mentions_and_scripts() {
        let html = r##"<a href="https://s.weibo.com/weibo?q=%23%E5%8A%A9%E6%8E%A8%E5%99%A8%E6%8D%95%E8%8E%B7%E6%88%90%E5%8A%9F%23&amp;from=1" target="_blank">#助推器捕获成功#</a> Michael Baylor 发布视频：<br /><br />编译自 X 推文（含视频）：Michael Baylor（<a href=/n/michaelbaylor usercard="name=@michaelbaylor">@michaelbaylor</a>） <a target="_blank" href="https://video.weibo.com/show?fid=1034:5378802067636229"><img class="icon-link" title="http://t.cn/AXQ8RBgl" src="https://h5.sinaimg.cn/x.png"/>Steed的围脖的微博视频</a> <a href="javascript:alert(1)">坏链接</a>"##;
        let links = inline_links(html);
        assert_eq!(links.len(), 2, "{links:?}");
        assert_eq!(s(&links[0]["text"]), "#助推器捕获成功#");
        assert_eq!(
            s(&links[0]["url"]),
            "https://s.weibo.com/weibo?q=%23%E5%8A%A9%E6%8E%A8%E5%99%A8%E6%8D%95%E8%8E%B7%E6%88%90%E5%8A%9F%23&from=1"
        );
        assert_eq!(s(&links[1]["text"]), "Steed的围脖的微博视频");
        assert_eq!(
            s(&links[1]["url"]),
            "https://video.weibo.com/show?fid=1034:5378802067636229"
        );
        let st = serde_json::json!({
            "user": {"id": 1649586835, "screen_name": "Steed的围脖"},
            "text": html,
            "mid": "5378802165219790",
            "created_at": "Tue Dec 22 05:50:32 +0800 2026"
        });
        let b = brief(&st).expect("brief");
        assert_eq!(s(&b["author"]), "Steed的围脖");
        assert!(s(&b["text"]).contains("Steed的围脖的微博视频"));
        assert_eq!(b["links"].as_array().map(|a| a.len()), Some(2));
        assert!(!s(&b["text"]).contains("<a"));
    }

    #[test]
    fn search_url_object_becomes_readable_search_card() {
        let o = serde_json::json!({
            "url_ori": "http://t.cn/AXQOiScC",
            "info": {
                "url_long": "http://weibo.com/p/230958type=1&q=%E9%A2%86%E5%AF%BC%E8%A6%81%E6%B1%8243%E7%A7%92",
                "title": "",
                "description": ""
            },
            "object": {
                "object_type": "webpage",
                "actions": [{"name": "搜索", "type": "link", "params": {"scheme": "sinaweibo://searchall?q=x"}}],
                "object": {
                    "summary": "1000+条最新讨论",
                    "display_name": "领导要求43秒无删减剪成30秒",
                    "action": ["search"],
                    "target_url": "https://s.weibo.com/weibo?q=%E9%A2%86%E5%AF%BC%E8%A6%81%E6%B1%8243%E7%A7%92%E6%97%A0%E5%88%A0%E5%87%8F%E5%89%AA%E6%88%9030%E7%A7%92",
                    "links": {"display_name": "领导要求43秒无删减剪成30秒",
                              "url": "https://s.weibo.com/weibo?q=%E9%A2%86%E5%AF%BC%E8%A6%81%E6%B1%8243%E7%A7%92%E6%97%A0%E5%88%A0%E5%87%8F%E5%89%AA%E6%88%9030%E7%A7%92"}
                }
            }
        });
        let c = card(&o).expect("card");
        assert_eq!(s(&c["kind"]), "search");
        assert_eq!(s(&c["title"]), "领导要求43秒无删减剪成30秒");
        assert_eq!(s(&c["desc"]), "1000+条最新讨论");
        assert!(s(&c["url"]).starts_with("https://s.weibo.com/weibo?q="));
        assert!(!s(&c["url"]).contains("/p/230958"));
    }

    #[test]
    fn ordinary_webpage_is_not_misclassified_as_search() {
        let o = serde_json::json!({
            "url_ori": "https://example.com/post?q=abc",
            "info": {"url_long": "https://example.com/post?q=abc", "title": "普通文章", "description": "正文"},
            "object": {"object_type": "webpage", "object": {"object_type": "webpage"}}
        });
        let c = card(&o).expect("card");
        assert_eq!(s(&c["kind"]), "web");
        assert_eq!(s(&c["title"]), "普通文章");
    }

    #[test]
    fn ai_summary_share_becomes_search_card_with_query() {
        let o = serde_json::json!({
            "url_ori": "http://t.cn/AXQ3ELUd",
            "info": {
                "url_long": "http://weibo.com/p/232964914b32638f06306b1e787eda93c21d0d",
                "title": "",
                "description": ""
            },
            "object": {
                "object_type": "ai_summary",
                "object": {
                    "object_type": "ai_summary",
                    "display_name": "芯片法案",
                    "title_main": "芯片法案",
                    "title_sub": "来自微博智搜深度思考版（DS-R1模型）",
                    "summary": "美国众议院以331票全票通过《2026年出口管制现代化法案》。",
                    "target_url": "https://m.s.weibo.com/applink/go2?noclose=1&url=sinaweibo%3A%2F%2Fsearchall%3Fcontainerid%3D230958%26q%3D%25E8%258A%25AF%25E7%2589%2587%25E6%25B3%2595%25E6%25A1%2588",
                    "short_url": "http://t.cn/AXQ3ReVZ"
                }
            }
        });
        let c = card(&o).expect("card");
        assert_eq!(s(&c["kind"]), "search");
        assert_eq!(s(&c["title"]), "芯片法案");
        assert_eq!(s(&c["query"]), "芯片法案");
        assert!(s(&c["desc"]).contains("美国众议院"), "desc={}", s(&c["desc"]));
        assert_eq!(
            s(&c["url"]),
            "https://s.weibo.com/aisearch?q=%E8%8A%AF%E7%89%87%E6%B3%95%E6%A1%88"
        );
        assert!(!s(&c["url"]).contains("/p/232964"));
    }

    #[test]
    fn ai_summary_query_can_be_decoded_from_applink_url() {
        let o = serde_json::json!({
            "url_ori": "http://t.cn/AXQ3ELUd",
            "info": {"url_long": "http://weibo.com/p/232964914b32638f06306b1e787eda93c21d0d"},
            "object": {
                "object_type": "ai_summary",
                "object": {
                    "object_type": "ai_summary",
                    "summary": "摘要正文",
                    "target_url": "https://m.s.weibo.com/applink/go2?noclose=1&url=sinaweibo%3A%2F%2Fsearchall%3Fcontainerid%3D230958%26q%3D%25E8%258A%25AF%25E7%2589%2587%25E6%25B3%2595%25E6%25A1%2588"
                }
            }
        });
        let c = card(&o).expect("card");
        assert_eq!(s(&c["kind"]), "search");
        assert_eq!(s(&c["title"]), "芯片法案");
    }

    #[test]
    fn weibo_article_card_exposes_title_time_author_and_summary() {
        let o = serde_json::json!({
            "url_ori": "http://t.cn/AX8wrB61",
            "info": {"url_long": "http://weibo.com/p/2309405380449886667130", "title": "", "description": ""},
            "object": {
                "object_type": "article",
                "object": {
                    "object_type": "article",
                    "display_name": "灵气是一种穿透力\n",
                    "create_at": "2026-12-26 18:57:59",
                    "summary": "",
                    "image": {"url": "https://wx2.sinaimg.cn/wap720/cov.jpg"},
                    "author": {"id": 1645820930, "display_name": "吴苏媚"},
                    "url": "https://weibo.com/ttarticle/p/show?id=2309405380449886667130"
                }
            }
        });
        let c = card(&o).expect("card");
        assert_eq!(s(&c["kind"]), "article");
        assert_eq!(s(&c["title"]), "灵气是一种穿透力");
        assert_eq!(s(&c["created"]), "2026-12-26 18:57:59");
        assert_eq!(s(&c["desc"]), "");
        assert_eq!(s(&c["author"]), "吴苏媚");
        assert_eq!(s(&c["author_uid"]), "1645820930");
        assert_eq!(s(&c["author_url"]), "https://weibo.com/u/1645820930");
        assert_eq!(s(&c["pic"]), "https://wx2.sinaimg.cn/wap720/cov.jpg");
        assert_eq!(s(&c["url"]), "https://weibo.com/ttarticle/p/show?id=2309405380449886667130");
        let mut o2 = o.clone();
        o2["object"]["object"]["summary"] = serde_json::json!("文章摘要正文");
        assert_eq!(s(&card(&o2).unwrap()["desc"]), "文章摘要正文");
    }

    #[test]
    fn weibo_post_card_gets_video_from_extend_info_when_page_info_missing() {
        // 群分享的博文链接（media_type=14）：离线 status 没有 page_info，但
        // extend_info.video_summary.video_oid 写着视频 oid（biz_ids 230444 佐证）。
        let mut st = serde_json::json!({
            "user": {"id": 2070213285, "screen_name": "天空菌"},
            "text": "“这种画风太对中国人的胃口了，国漫不火谁火！太惊艳了！”",
            "mid": "5382265777684968",
            "created_at": "Thu Dec 31 19:13:42 +0800 2026",
            "biz_ids": [230444],
            "extend_info": {"video_summary": {"video_oid": "1034:5382265249923157"}}
        });
        let b = brief(&st).expect("brief");
        assert_eq!(s(&b["video"]["oid"]), "1034:5382265249923157");
        assert_eq!(s(&b["video"]["play"]), "/api/video?oid=1034:5382265249923157");
        assert_eq!(s(&b["video"]["href"]), "https://video.weibo.com/show?fid=1034:5382265249923157");
        assert_eq!(b["has_video"], json!(true));
        // 有 page_info 时仍以 page_info 为准（封面 / 时长 / 标题都来自它）。
        st["page_info"] = json!({
            "object_type": "video", "object_id": "1034:5374853092671503",
            "media_info": {"duration": 12},
            "page_pic": "https://wx1.sinaimg.cn/a.jpg"
        });
        let b2 = brief(&st).expect("brief2");
        assert_eq!(s(&b2["video"]["oid"]), "1034:5374853092671503");
        assert_eq!(s(&b2["video"]["cover"]), "https://wx1.sinaimg.cn/a.jpg");
        // 没有 video_oid 的普通博文不该凭空出视频。
        let plain = json!({"user": {"id": 1, "screen_name": "x"}, "text": "普通博文", "mid": "1"});
        let b3 = brief(&plain).expect("brief3");
        assert!(b3["video"].is_null());
        assert_eq!(b3["has_video"], json!(false));
    }

    #[test]
    fn weibo_pic_gets_live_photo_video() {
        // 博文配图实况（Live Photo）：status.live_photo_video_data[pid].usid →
        // /api/video?u=https%3A%2F%2Fvideo.weibo.com%2Fmedia%2Fplay%3Flivephoto%3D…mov
        let usid = "002VqCppjx08DzZzJYmY0h041100bPLu0k01";
        let pid = "c58e1435ly1ikkh43yiafj20u01hcduv";
        let st = json!({
            "user": {"id": "3314422837", "screen_name": "首都一橘"},
            "text": "公主礼薇薇酱🥰🥰",
            "mid": "5382329583274800",
            "pic_ids": [pid],
            "live_photo_video_data": {pid: {"usid": usid}}
        });
        let b = brief(&st).expect("brief");
        let p = &b["pics"][0];
        assert_eq!(s(&p["thumb"]), format!("https://wx1.sinaimg.cn/thumbnail/{pid}.jpg"));
        let v = s(&p["live"]["video"]);
        assert!(v.starts_with("/api/video?u=https%3A%2F%2Fvideo.weibo.com%2Fmedia%2Fplay%3Flivephoto%3Dhttps%253A%252F%252Fus.sinaimg.cn%252F"), "got: {v}");
        assert!(v.ends_with(&format!("{usid}.mov")), "got: {v}");
        // usid_hd 优先
        let st2 = json!({
            "user": {"id": 1, "screen_name": "x"}, "text": "t", "mid": "1", "pic_ids": [pid],
            "live_photo_video_data": {pid: {"usid": usid, "usid_hd": "000ghM21jx08CGLLT6kD0h0411004msL0k01"}}
        });
        assert!(s(&brief(&st2).unwrap()["pics"][0]["live"]["video"]).contains("000ghM21jx08CGLLT6kD0h0411004msL0k01.mov"));
        // 普通图不带 live
        let plain = json!({"user": {"id": 1, "screen_name": "x"}, "text": "t", "mid": "1", "pic_ids": [pid]});
        assert!(brief(&plain).unwrap()["pics"][0]["live"].is_null());
    }
}
