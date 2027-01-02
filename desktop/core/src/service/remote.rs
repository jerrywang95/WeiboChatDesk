use super::*;
use crate::message::{cards, escape};
use regex::Regex;
use reqwest::{blocking::Client, redirect::Policy, Url};
use std::{io::Read, time::Duration};

fn client() -> Result<Client> {
    client_for(17)
}
fn client_for(secs: u64) -> Result<Client> {
    Ok(Client::builder().redirect(Policy::none()).timeout(Duration::from_secs(secs)).user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36").build()?)
}
fn get(a: &account::Account, url: &str) -> Result<Value> {
    Ok(serde_json::from_slice(
        &media::fetch(a, url, 8 * 1024 * 1024)?.0,
    )?)
}
pub(super) fn video(oid: &str) -> Result<Value> {
    video_t(oid, 17)
}
/// 画质菜单合并用：本地已有可播版本时短暂尝试远端的短超时查询（断网时 2 秒内放弃，不拖住菜单）。
pub(super) fn video_quick(oid: &str) -> Result<Value> {
    video_t(oid, 2)
}
fn video_t(oid: &str, secs: u64) -> Result<Value> {
    // 测试桩：离线/元信息刷新路径的确定性模拟（仅测试构建生效，正常构建不存在这段）
    #[cfg(test)]
    if oid == "1034:123456789" {
        return Err("mock offline metadata request".into());
    }
    // 测试桩：未缓存视频联网取元信息的成功路径（仅测试构建生效）
    #[cfg(test)]
    if oid == "1034:000000002" {
        return Ok(json!({"ok":true,"oid":oid,"urls":{"720p":"https://offline.invalid/hd.mp4","1080p":"https://offline.invalid/fhd.mp4"},"qualities":["720p","1080p"],"default":"720p","duration":15.0,"cache":true,"title":"远端标题","cover":"https://offline.invalid/c.jpg"}));
    }
    if !Regex::new(r"^[0-9]{1,6}:[0-9]{6,25}$")?.is_match(oid) {
        return Err("oid".into());
    }
    let query = json!({"Component_Play_Playinfo":{"oid":oid}});
    let res = client_for(secs)?
        .get("https://h5.video.weibo.com/api/component")
        .header("Referer", "https://h5.video.weibo.com/")
        .query(&[
            ("page", format!("/show/{oid}")),
            ("data", query.to_string()),
        ])
        .send()?
        .error_for_status()?;
    let doc: Value = serde_json::from_reader(res.take(2 * 1024 * 1024))?;
    let info = &doc["data"]["Component_Play_Playinfo"];
    let mut urls = json!({});
    for raw in info["urls"]
        .as_object()
        .into_iter()
        .flat_map(|o| o.values())
        .filter_map(Value::as_str)
    {
        let Ok(u) = Url::parse("https://h5.video.weibo.com/")?.join(raw) else {
            continue;
        };
        if !u
            .host_str()
            .is_some_and(|h| h.ends_with(".weibocdn.com") || h.ends_with(".sinaimg.cn"))
        {
            continue;
        }
        let label = u
            .query_pairs()
            .find(|p| p.0 == "label")
            .map(|p| p.1.into_owned())
            .unwrap_or_default();
        let key = match label.as_str() {
            "mp4_1080p" => "1080p".into(),
            "mp4_720p" => "720p".into(),
            "mp4_hd" => "480p".into(),
            _ => format!("q{}", urls.as_object().unwrap().len()),
        };
        urls[key] = json!(u.as_str())
    }
    let mut qs: Vec<_> = urls.as_object().unwrap().keys().cloned().collect();
    qs.sort_by_key(|v| match v.as_str() {
        "480p" => 0,
        "720p" => 1,
        "1080p" => 2,
        _ => 3,
    });
    let pick = if urls["720p"].is_string() {
        "720p"
    } else {
        qs.first().ok_or("no video")?
    };
    let dur = info["duration"]
        .as_f64()
        .or_else(|| info["duration"].as_str()?.parse().ok())
        .unwrap_or_default();
    Ok(
        json!({"ok":true,"oid":oid,"urls":urls,"qualities":qs,"default":pick,"duration":dur,"cache":dur<=600.0,"title":info["title"],"cover":info["cover_image"]}),
    )
}
fn meta_content(html: &str, key: &str) -> String {
    static META: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"(?is)<meta\s+[^>]*>").unwrap());
    static CONTENT: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r#"(?is)content\s*=\s*["'](.*?)["']"#).unwrap());
    let lower = key.to_ascii_lowercase();
    let head: String = html.chars().take(250_000).collect();
    for m in META.find_iter(&head) {
        let tag = m.as_str();
        if !tag.to_ascii_lowercase().contains(&lower) {
            continue;
        }
        if let Some(c) = CONTENT.captures(tag) {
            let v = cards::clean(&c[1]);
            if !v.is_empty() {
                return v;
            }
        }
    }
    String::new()
}
fn wx_field(html: &str, patterns: &[&str]) -> String {
    for p in patterns {
        if let Ok(re) = Regex::new(p) {
            if let Some(c) = re.captures(html) {
                let v = cards::clean(&c[1]);
                if !v.is_empty() {
                    return v;
                }
            }
        }
    }
    String::new()
}
fn wechat_preview(html: &str, url: &str) -> Value {
    let og_title = meta_content(html, "og:title");
    let title = if og_title.is_empty() {
        wx_field(
            html,
            &[
                r#"(?is)var msg_title = ["'](.*?)["']"#,
                r#"(?is)id="activity-name"[^>]*>(.*?)</h1>"#,
                r#"(?is)class="rich_media_title"[^>]*>(.*?)</h1>"#,
            ],
        )
    } else {
        og_title
    };
    let account = wx_field(
        html,
        &[
            r#"(?is)id="js_name"[^>]*>(.*?)<"#,
            r#"(?is)var nickname = ["'](.*?)["']"#,
            r#"(?is)rich_media_meta_nickname"[^>]*>(.*?)<"#,
        ],
    );
    let og_image = meta_content(html, "og:image");
    let cover = if og_image.is_empty() {
        wx_field(html, &[r#"(?is)var msg_cdn_url = "(.*?)""#])
    } else {
        og_image
    };
    let mut body = String::new();
    if let Some(i) = html.find("id=\"js_content\"") {
        let start = html[..i].rfind('<').unwrap_or(0);
        let mut end = (start + 60_000).min(html.len());
        while end > start && !html.is_char_boundary(end) {
            end -= 1;
        }
        let seg = &html[start..end];
        static STRIP: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
            Regex::new(r"(?is)<script[^>]*>.*?</script>|<style[^>]*>.*?</style>|<noscript[^>]*>.*?</noscript>").unwrap()
        });
        body = cards::clean(&STRIP.replace_all(seg, " "));
    }
    let mut desc = meta_content(html, "og:description");
    if desc.is_empty() {
        desc = meta_content(html, "description");
    }
    if desc.is_empty() {
        desc = body.chars().take(200).collect();
    }
    let created = wx_field(html, &[r#"(?is)var ct = "(\d+)""#]);
    let cut = |s: &str, n: usize| -> String { s.chars().take(n).collect() };
    json!({
        "ok": true,
        "kind": "wechat",
        "title": cut(&title, 200),
        "desc": cut(&desc, 400),
        "text": cut(&body, 600),
        "site": "微信公众号",
        "account": cut(&account, 60),
        "image": cover,
        "created": created,
        "url": url,
    })
}
/// 按 Content-Encoding 还原响应体。部分站点（如 www.bilibili.com）无论请求带没带 Accept-Encoding
/// 都回 gzip，而 reqwest 未启用 gzip feature 不会自动解压——不还原就会把压缩字节当 HTML，
/// og/title 一条都匹配不到，预览退化成空标题（卡片只剩平台徽标和域名）。
fn decode_body(encoding: &str, bytes: Vec<u8>) -> Result<Vec<u8>> {
    let has = |name: &str| encoding.split(',').any(|e| e.trim().eq_ignore_ascii_case(name));
    const MAX: u64 = 4 * 1024 * 1024;
    if has("gzip") || has("x-gzip") {
        let mut out = Vec::new();
        flate2::read::GzDecoder::new(&bytes[..])
            .take(MAX)
            .read_to_end(&mut out)?;
        return Ok(out);
    }
    if has("deflate") {
        let mut out = Vec::new();
        if flate2::read::ZlibDecoder::new(&bytes[..])
            .take(MAX)
            .read_to_end(&mut out)
            .is_err()
        {
            out.clear();
            flate2::read::DeflateDecoder::new(&bytes[..])
                .take(MAX)
                .read_to_end(&mut out)?;
        }
        return Ok(out);
    }
    Ok(bytes)
}
fn tweet_id(url: &Url) -> Option<String> {
    let segs: Vec<String> = url
        .path_segments()
        .map(|s| s.map(str::to_string).collect())
        .unwrap_or_default();
    segs.iter()
        .position(|s| s == "status" || s == "statuses")
        .and_then(|i| segs.get(i + 1))
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .cloned()
}
/// oEmbed html → 推文正文（<p> 里的内容；去掉 <br> 之外的标签并还原实体）
fn oembed_text(html: &str) -> String {
    static P: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"(?is)<p[^>]*>(.*?)</p>").unwrap());
    let inner = P
        .captures(html)
        .map(|c| c[1].to_string())
        .unwrap_or_default();
    cards::clean(&inner)
}
fn twitter_preview(url: &Url) -> Result<Value> {
    let id = tweet_id(url).ok_or("tweet id")?;
    let api = format!(
        "https://publish.twitter.com/oembed?omit_script=1&url={}",
        escape(&format!("https://x.com/i/status/{id}"))
    );
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(12))
        .user_agent("Mozilla/5.0 Chrome/131.0.0.0")
        .build()?;
    let res = client.get(&api).send()?.error_for_status()?;
    let mut body = Vec::new();
    res.take(512 * 1024).read_to_end(&mut body)?;
    let data: Value = serde_json::from_slice(&body)?;
    let author = data["author_name"].as_str().unwrap_or("").trim();
    let handle = data["author_url"]
        .as_str()
        .unwrap_or("")
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("")
        .trim();
    let text = oembed_text(data["html"].as_str().unwrap_or(""));
    let title = if author.is_empty() {
        "X".to_string()
    } else if handle.is_empty() {
        format!("{author} on X")
    } else {
        format!("{author} (@{handle}) on X")
    };
    Ok(json!({
        "ok": !text.is_empty() || !author.is_empty(),
        "kind": "web",
        "title": title.chars().take(200).collect::<String>(),
        "desc": text.chars().take(400).collect::<String>(),
        "text": text.chars().take(600).collect::<String>(),
        "site": "X",
        "pic": "",
        "image": "",
        "url": url.as_str(),
    }))
}
const MOBILE_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";
fn is_douyin_host(host: &str) -> bool {
    matches!(
        host,
        "douyin.com" | "www.douyin.com" | "v.douyin.com" | "m.douyin.com" | "iesdouyin.com" | "www.iesdouyin.com"
    )
}
fn douyin_id(url: &str) -> Option<String> {
    let u = Url::parse(url).ok()?;
    let segs: Vec<&str> = u.path_segments()?.collect();
    for w in segs.windows(2) {
        if matches!(w[0], "video" | "note" | "slides")
            && w[1].len() >= 10
            && w[1].bytes().all(|b| b.is_ascii_digit())
        {
            return Some(w[1].to_string());
        }
    }
    None
}
fn value_text(v: &Value) -> String {
    v.as_str()
        .map(str::to_string)
        .or_else(|| v.as_i64().map(|n| n.to_string()))
        .unwrap_or_default()
}
/// 抖音分享页 HTML 的 window._ROUTER_DATA → 作品预览（作者/文案/发布时间/点赞评论转发收藏）
fn douyin_preview(html: &str, url: &str) -> Option<Value> {
    static R: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"(?s)window\._ROUTER_DATA\s*=\s*(\{.*?\})\s*;?\s*</script>").unwrap()
    });
    let cap = R.captures(html)?;
    let data: Value = serde_json::from_str(&cap[1]).ok()?;
    let ld = data.get("loaderData")?.as_object()?;
    let mut item: Option<&Value> = None;
    for v in ld.values() {
        for key in ["videoInfoRes", "noteInfoRes"] {
            if let Some(first) = v
                .get(key)
                .and_then(|x| x.get("item_list"))
                .and_then(Value::as_array)
                .and_then(|a| a.first())
            {
                item = Some(first);
                break;
            }
        }
        if item.is_some() {
            break;
        }
    }
    let item = item?;
    let desc = item["desc"].as_str().unwrap_or("").trim().to_string();
    let author = item["author"]["nickname"].as_str().unwrap_or("").trim().to_string();
    let author_uid = value_text(&item["author"]["unique_id"]);
    let author_uid = if author_uid.trim().is_empty() {
        value_text(&item["author"]["short_id"])
    } else {
        author_uid
    };
    if desc.is_empty() && author.is_empty() {
        return None;
    }
    let num = |v: &Value| {
        v.as_i64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            .unwrap_or(0)
    };
    let st = &item["statistics"];
    Some(json!({
        "ok": true,
        "kind": "douyin",
        "title": "",
        "desc": desc,
        "text": desc,
        "author": author,
        "author_uid": author_uid.trim(),
        "created": num(&item["create_time"]),
        "stats": {
            "like": num(&st["digg_count"]),
            "comment": num(&st["comment_count"]),
            "share": num(&st["share_count"]),
            "collect": num(&st["collect_count"]),
        },
        "duration": num(&item["video"]["duration"]),
        "site": "抖音",
        "image": "",
        "url": url,
    }))
}
/// B 站链接（bilibili.com/video/BV… 或 b23.tv 短链）→ BV 号
fn bilibili_bv(url: &Url) -> Option<String> {
    let host = url.host_str()?.to_ascii_lowercase();
    if !(host == "bilibili.com"
        || host.ends_with(".bilibili.com")
        || host == "b23.tv"
        || host.ends_with(".b23.tv")
        || host == "bili2233.cn"
        || host.ends_with(".bili2233.cn"))
    {
        return None;
    }
    static BV: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"BV[0-9A-Za-z]{10}").unwrap());
    BV.find(url.as_str()).map(|m| m.as_str().to_string())
}
/// B 站 web-interface/view 接口 JSON → 卡片预览（标题 / UP 主 / 时长 / 发布时间 / 播放·弹幕·点赞·投币·收藏·转发 / 封面）
fn bilibili_json(v: &Value) -> Option<Value> {
    if v["code"].as_i64() != Some(0) {
        return None;
    }
    let d = &v["data"];
    if !d.is_object() {
        return None;
    }
    let num = |x: &Value| {
        x.as_i64()
            .or_else(|| x.as_str().and_then(|s| s.parse().ok()))
            .unwrap_or(0)
    };
    let title = d["title"].as_str().unwrap_or("").trim();
    let mut desc = d["desc"].as_str().unwrap_or("").trim().to_string();
    if desc == "-" || desc == "—" {
        desc.clear();
    }
    let mut cover = d["pic"].as_str().unwrap_or("").trim().to_string();
    if cover.starts_with("http://") {
        cover.replace_range(0..7, "https://");
    }
    let bvid = d["bvid"].as_str().unwrap_or("").to_string();
    if bvid.is_empty() && title.is_empty() {
        return None;
    }
    let st = &d["stat"];
    Some(json!({
        "ok": true,
        "kind": "bilibili",
        "platform": "bilibili",
        "bvid": bvid,
        "title": title.chars().take(200).collect::<String>(),
        "desc": desc.chars().take(400).collect::<String>(),
        "text": desc.chars().take(600).collect::<String>(),
        "author": d["owner"]["name"].as_str().unwrap_or("").trim().chars().take(80).collect::<String>(),
        "author_uid": value_text(&d["owner"]["mid"]),
        "created": num(&d["pubdate"]),
        "duration": num(&d["duration"]),
        "stats": {
            "view": num(&st["view"]),
            "danmaku": num(&st["danmaku"]),
            "like": num(&st["like"]),
            "coin": num(&st["coin"]),
            "favorite": num(&st["favorite"]),
            "share": num(&st["share"]),
            "reply": num(&st["reply"]),
        },
        "site": "哔哩哔哩",
        "image": cover,
        "url": format!("https://www.bilibili.com/video/{bvid}"),
    }))
}
fn bilibili_preview(bvid: &str) -> Result<Value> {
    let client = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(12))
        .user_agent("Mozilla/5.0 Chrome/131.0.0.0")
        .build()?;
    let res = client
        .get("https://api.bilibili.com/x/web-interface/view")
        .query(&[("bvid", bvid)])
        .header("Referer", "https://www.bilibili.com/")
        .send()?
        .error_for_status()?;
    let mut body = Vec::new();
    res.take(512 * 1024).read_to_end(&mut body)?;
    let data: Value = serde_json::from_slice(&body)?;
    bilibili_json(&data).ok_or_else(|| "bilibili api".into())
}
fn photo_source(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    host.ends_with(".sinaimg.cn")
        && url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && ["jpg", "jpeg", "png", "webp", "gif", "avif"]
            .contains(&url.path().rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str())
}

fn repost_photo(html: &str) -> Option<Url> {
    let re = Regex::new(r#"(?is)<div\b[^>]*\bclass=["']img-box["'][^>]*>\s*<img\b[^>]*?\ssrc=["']([^"']+)["']"#).ok()?;
    let url = Url::parse(&re.captures(html)?[1].replace("&amp;", "&")).ok()?;
    photo_source(&url).then_some(url)
}

/// weibo.com 链接里的博文 bid（路径最后一段）：
/// - weibo.com/<uid>/<bid>、weibo.com/status/<bid>、m.weibo.cn/detail/<数字 mid>
/// - weibo.com/p/<page_id>（page_id = 100000<uid>_<bid>，下划线后面那段才是博文 bid，
///   博文链接卡片（media_type=14）的 info.url_long 常是这个形态，如 …_Ryw6Jwfd6）
fn weibo_bid_path(url: &Url) -> Option<&str> {
    let last = url.path_segments().and_then(|mut it| it.next_back())?;
    if url.path().starts_with("/p/") {
        if let Some((_, b)) = last.rsplit_once('_') {
            if (5..=12).contains(&b.len()) && b.bytes().all(|c| c.is_ascii_alphanumeric()) {
                return Some(b);
            }
        }
    }
    Some(last)
}
fn preview(a: &account::Account, source: &str, video_only: bool, photo_only: bool) -> Result<Value> {
    let mut url = Url::parse(source)?;
    for _ in 0..5 {
        let host = url.host_str().ok_or("host")?.to_owned();
        if !matches!(url.scheme(), "http" | "https")
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return Err("url".into());
        }
        // 图片探测只允许匿名访问短链和转发图片页，每一跳都重新判断。
        if photo_only {
            if photo_source(&url) {
                return Ok(json!({"ok":true,"image":url.as_str()}));
            }
            if url.scheme() != "https" || !(host == "t.cn" ||
                (host == "photo.weibo.com" && url.path().starts_with("/h5/repost/reppic_id/"))) {
                return Ok(json!({"ok":false}));
            }
        }
        // B 站视频：b23.tv 短链先跟随上一轮跳转拿到 BV 号；接口失败再退回通用 og 解析
        if let Some(bvid) = bilibili_bv(&url) {
            if video_only {
                return Ok(json!({"ok":false,"kind":"link","video":false}));
            }
            if let Ok(v) = bilibili_preview(&bvid) {
                return Ok(v);
            }
        }
        if matches!(host.as_str(), "weibo.com" | "www.weibo.com" | "m.weibo.cn") {
            let raw = weibo_bid_path(&url).ok_or("bid")?;
            if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err("bid".into());
            }
            // m.weibo.cn/detail/<数字 mid>：移动端页面要登录，先转 base62 bid 走 PC 接口。
            let converted = if host == "m.weibo.cn" && raw.len() >= 10 && raw.bytes().all(|b| b.is_ascii_digit()) {
                cards::mid_to_bid(raw)
            } else {
                String::new()
            };
            let bid = if converted.is_empty() { raw.to_string() } else { converted };
            let mut st = get(a, &format!("https://weibo.com/ajax/statuses/show?id={bid}"))?;
            if video_only {
                let pi = &st["page_info"];
                let mi = &pi["media_info"];
                let mp4 = ["stream_url_hd", "stream_url", "mp4_hd_url", "mp4_sd_url"]
                    .iter()
                    .find_map(|k| mi[*k].as_str().filter(|u| u.starts_with("http")));
                if let Some(u) = mp4 {
                    return Ok(
                        json!({"ok":true,"kind":"video","video":true,"page_url":url.as_str(),"play":format!("/api/video?u={}",escape(u)),"cover":pi["page_pic"],"duration":mi["duration"],"orientation":mi["video_orientation"]}),
                    );
                }
                return Ok(json!({"ok":false,"kind":"link","video":false}));
            }
            if st["isLongText"] == true {
                if let Ok(full) = get(
                    a,
                    &format!("https://weibo.com/ajax/statuses/longtext?id={bid}"),
                ) {
                    st["longTextContent"] = full["longTextContent"].clone();
                }
            }
            let mut out = cards::brief(&st).ok_or("post")?;
            let raw_html = st["longTextContent"]
                .as_str()
                .filter(|v| !cards::clean(v).is_empty())
                .or_else(|| st["text"].as_str())
                .unwrap_or_default();
            out["text"] = json!(cards::clean(raw_html));
            let links = cards::inline_links(raw_html);
            if links.is_empty() {
                if let Some(o) = out.as_object_mut() {
                    o.remove("links");
                }
            } else {
                out["links"] = json!(links);
            }
            out["ok"] = json!(true);
            out["kind"] = json!("weibo");
            out["v"] = json!(2);
            out["url"] = json!(url.as_str());
            return Ok(out);
        }
        if matches!(
            host.as_str(),
            "x.com" | "www.x.com" | "mobile.x.com" | "twitter.com" | "www.twitter.com" | "mobile.twitter.com"
        ) {
            // X / Twitter 的页面只给 JS 壳（标题固定是 "X"），og 标签时有时无；
            // 改用官方 oEmbed 拿作者与推文正文，拿不到就明确失败，别把壳页面当解析结果。
            if video_only {
                return Ok(json!({"ok":false,"kind":"link","video":false}));
            }
            return twitter_preview(&url).or_else(|_| Ok(json!({"ok":false})));
        }
        if video_only && host != "t.cn" {
            break;
        }
        // Use only public IPv4 answers and pin the connection to the validated address.
        use std::net::{IpAddr, ToSocketAddrs};
        let addr = (host.as_str(), url.port_or_known_default().ok_or("port")?)
            .to_socket_addrs()?
            .find(|addr| match addr.ip() {
                IpAddr::V4(ip) => {
                    !ip.is_private()
                        && !ip.is_link_local()
                        && !ip.is_loopback()
                        && !ip.is_multicast()
                        && !ip.is_broadcast()
                        && !ip.is_documentation()
                        && ip.octets()[0] != 0
                        && ip.octets()[0] < 224
                        && !(ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1]))
                }
                _ => false,
            })
            .ok_or("address")?;
        let res = Client::builder()
            .no_proxy()
            .resolve(&host, addr)
            .redirect(Policy::none())
            .timeout(Duration::from_secs(12))
            .user_agent(if is_douyin_host(&host) {
                MOBILE_UA
            } else {
                "Mozilla/5.0 Chrome/131.0.0.0"
            })
            .build()?
            .get(url.clone())
            .send()?;
        if res.status().is_redirection() {
            url = url.join(res.headers().get("location").ok_or("location")?.to_str()?)?;
            continue;
        }
        let mut bytes = vec![];
        let encoding = res
            .headers()
            .get("content-encoding")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        res.error_for_status()?
            .take(1536 * 1024)
            .read_to_end(&mut bytes)?;
        let bytes = decode_body(&encoding, bytes)?;
        let html = String::from_utf8_lossy(&bytes);
        if photo_only {
            return Ok(match repost_photo(&html).filter(|_| host == "photo.weibo.com") {
                Some(pic) => json!({"ok":true,"image":pic.as_str()}),
                None => json!({"ok":false}),
            });
        }
        if url.host_str() == Some("mp.weixin.qq.com") {
            return Ok(wechat_preview(&html, url.as_str()));
        }
        if is_douyin_host(url.host_str().unwrap_or("")) {
            if let Some(v) = douyin_preview(&html, url.as_str()) {
                return Ok(v);
            }
            // 网页版视频页是 SPA（没有 _ROUTER_DATA）：换成 iesdouyin 分享页再来一次
            if let Some(id) = douyin_id(url.as_str()) {
                let share = format!("https://www.iesdouyin.com/share/video/{id}/");
                if url.as_str() != share {
                    if let Ok(next) = Url::parse(&share) {
                        url = next;
                        continue;
                    }
                }
            }
            return Ok(json!({"ok": false}));
        }
        let capture = |pattern: &str| {
            Regex::new(pattern)
                .ok()
                .and_then(|r| r.captures(&html))
                .map(|c| cards::clean(&c[1]))
                .unwrap_or_default()
        };
        let mut title = capture(
            r#"(?is)<meta[^>]+(?:property|name)=["']og:title["'][^>]+content=["']([^"']*)"#,
        );
        if title.is_empty() {
            title = capture(r"(?is)<title[^>]*>(.*?)</title>")
        }
        let desc = capture(
            r#"(?is)<meta[^>]+(?:property|name)=["'](?:og:)?description["'][^>]+content=["']([^"']*)"#,
        );
        let pic = capture(
            r#"(?is)<meta[^>]+(?:property|name)=["']og:image["'][^>]+content=["']([^"']*)"#,
        );
        return Ok(
            json!({"ok":!title.is_empty()||!desc.is_empty(),"kind":"web","title":title.chars().take(300).collect::<String>(),"desc":desc.chars().take(800).collect::<String>(),"pic":pic,"image":pic,"url":url.as_str()}),
        );
    }
    Err("no preview".into())
}
fn emoji_categories() -> &'static Value {
    static CATS: std::sync::LazyLock<Value> = std::sync::LazyLock::new(|| {
        serde_json::from_str(include_str!("emoji_categories.json")).unwrap_or_default()
    });
    &CATS
}
fn emoji_extra() -> &'static Vec<(String, String)> {
    static EXTRA: std::sync::LazyLock<Vec<(String, String)>> = std::sync::LazyLock::new(|| {
        let raw: Value =
            serde_json::from_str(include_str!("emoji_extra.json")).unwrap_or_default();
        raw.as_object()
            .into_iter()
            .flatten()
            .filter_map(|(phrase, path)| {
                let p = path.as_str()?;
                if phrase.is_empty() || p.is_empty() {
                    return None;
                }
                Some((
                    phrase.clone(),
                    if p.starts_with("http") {
                        p.to_string()
                    } else {
                        format!("https://face.t.sinajs.cn/t4/appstyle/expression/ext/normal{p}")
                    },
                ))
            })
            .collect()
    });
    &EXTRA
}
fn truthy(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().is_some_and(|n| n != 0),
        Some(Value::String(s)) => !s.is_empty() && s != "0" && s != "false",
        _ => false,
    }
}
fn with_emoji_extra(mut payload: Value) -> Value {
    let mut items: Vec<Value> = payload["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|it| {
            let obj = it.as_object()?;
            let p = obj.get("p").and_then(Value::as_str).unwrap_or_default();
            let mut out = obj.clone();
            let hot = truthy(out.get("hot"));
            if out.contains_key("c") {
                let c = out
                    .get("c")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                out.insert("c".into(), json!(c));
                out.insert("hot".into(), json!(hot));
            } else if let Some(meta) = emoji_categories().get(p).and_then(Value::as_array) {
                let cat = meta.first().and_then(Value::as_str).unwrap_or_default();
                out.insert("c".into(), json!(cat));
                out.insert("hot".into(), json!(hot || truthy(meta.get(1))));
            } else {
                out.insert("c".into(), json!(""));
                out.insert("hot".into(), json!(hot));
            }
            Some(Value::Object(out))
        })
        .collect();
    let known: std::collections::HashSet<String> = items
        .iter()
        .filter_map(|v| v["p"].as_str().map(str::to_owned))
        .collect();
    for (p, u) in emoji_extra() {
        if !known.contains(p) {
            items.push(json!({"p":p,"u":u,"c":"其他","hot":false}));
        }
    }
    payload["items"] = json!(items);
    payload
}

// 与网页版共用更新面板。checked_at 使用 Unix 秒，桌面端只链接到正式发布页。
fn release_info(doc: &Value, current: &str, checked_ms: i64) -> Result<Value> {
    fn version(raw: &str) -> Result<[u32; 3]> {
        let parts = raw.split('.').map(str::parse::<u32>).collect::<std::result::Result<Vec<_>, _>>()?;
        parts.try_into().map_err(|_| "invalid release tag".into())
    }
    let tag = doc["tag_name"].as_str().ok_or("tag")?;
    let latest = tag.strip_prefix('v').unwrap_or(tag);
    let available = version(latest)? > version(current)?;
    let page = format!("https://github.com/jerrywang95/WeiboChatDesk/releases/tag/{tag}");
    Ok(json!({
        "ok":true, "current":current, "update_available":available,
        "release_url":page, "checked_at":checked_ms / 1000,
        "latest":{"version":latest, "tag":tag, "name":doc["name"], "page_url":page,
                  "notes":doc["body"].as_str().unwrap_or_default(), "published_at":doc["published_at"]}
    }))
}

pub(super) fn remote(a: &account::Account, route: &str, p: &Params) -> Result<Value> {
    let arg = |k: &str| p.get(k).map(String::as_str).unwrap_or_default();
    match route {
        "profile-card" => {
            let uid = arg("uid").parse::<u64>()?;
            let data = get(a, &format!("https://weibo.com/ajax/profile/info?uid={uid}"))?;
            let u = &data["data"]["user"];
            if u["id"].is_null() {
                return Err("profile".into());
            }
            Ok(
                json!({"ok":true,"uid":uid.to_string(),"name":u["screen_name"],"avatar":u["avatar_large"],"desc":u["description"],"followers":u["followers_count"],"friends":u["friends_count"],"statuses":u["statuses_count"],"verified":u["verified"],"verified_reason":u["verified_reason"],"location":u["location"],"gender":u["gender"],"profile_url":format!("https://weibo.com/u/{uid}")}),
            )
        }
        "rtvideo" | "linkpreview" => preview(a, arg("u"), route == "rtvideo", route == "linkpreview" && arg("photo") == "1"),
        "videoinfo" => {
            let mut info = video(arg("oid"))?;
            info.as_object_mut().unwrap().remove("urls");
            Ok(info)
        }
        "update/check" => {
            let res = client()?
                .get("https://api.github.com/repos/jerrywang95/WeiboChatDesk/releases/latest")
                .send()?
                .error_for_status()?;
            let doc: Value = serde_json::from_reader(res.take(1024 * 1024))?;
            release_info(&doc, env!("CARGO_PKG_VERSION"), now())
        }
        "attitudes" => {
            let path = a.root.join("cache/attitudes.json");
            if let Ok(meta) = fs::metadata(&path) {
                let fresh = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.elapsed().ok())
                    .is_some_and(|d| d.as_secs() < 86400);
                if fresh {
                    if let Ok(v) = serde_json::from_slice::<Value>(&fs::read(&path)?) {
                        if v["items"].as_array().is_some_and(|r| !r.is_empty()) {
                            return Ok(v);
                        }
                    }
                }
            }
            let fetched = (|| -> Result<Value> {
                let data = get(
                    a,
                    "https://api.weibo.com/webim/query_primary_info.json?source=209678993",
                )?;
                let rows = data["attitude_config"]["attitudes"]
                    .as_array()
                    .ok_or("attitudes")?;
                let mut out = vec![];
                let mut seen = std::collections::HashSet::new();
                for row in rows {
                    let name = row.as_str().unwrap_or_default().trim();
                    if !name.is_empty() && name.chars().count() <= 32 && seen.insert(name.to_owned())
                    {
                        out.push(json!(name));
                        if out.len() >= 60 {
                            break;
                        }
                    }
                }
                if out.is_empty() {
                    return Err("attitudes".into());
                }
                Ok(json!({"items":out,"fallback":false}))
            })();
            match fetched {
                Ok(v) => {
                    let _ = media::save(&path, &serde_json::to_vec(&v)?);
                    Ok(v)
                }
                Err(e) => {
                    if let Ok(bytes) = fs::read(&path) {
                        if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                            if v["items"].as_array().is_some_and(|r| !r.is_empty()) {
                                return Ok(v);
                            }
                        }
                    }
                    Err(e)
                }
            }
        }
        "emotions" => {
            let path = a.root.join("cache/emotions.json");
            if let Ok(bytes) = fs::read(&path) {
                if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                    if v["items"].as_array().is_some_and(|r| !r.is_empty()) {
                        return Ok(with_emoji_extra(v));
                    }
                }
            }
            let data = get(
                a,
                "https://api.weibo.com/webim/emotions.json?source=209678993",
            )?;
            let rows = data
                .as_array()
                .or_else(|| data["items"].as_array())
                .or_else(|| data["emotions"].as_array())
                .ok_or("emotions")?;
            let items: Vec<_> = rows
                .iter()
                .filter(|r| r["phrase"].is_string() && r["url"].is_string())
                .map(|r| json!({"p":r["phrase"],"u":r["url"],"c":r["category"],"hot":r["hot"]}))
                .collect();
            let result = json!({"items":items});
            media::save(&path, &serde_json::to_vec(&result)?)?;
            Ok(with_emoji_extra(result))
        }
        _ => Err("unknown route".into()),
    }
}
#[cfg(test)]
mod tests {
    use super::decode_body;

    #[test]
    fn update_panel_contract() {
        let doc = serde_json::json!({"tag_name":"v0.6.10","body":"更新说明","published_at":"2027-01-01T00:00:00Z"});
        let r = super::release_info(&doc, "0.6.4", 1_800_000_000_999).unwrap();
        assert_eq!(r["checked_at"], 1_800_000_000);
        assert_eq!(r["update_available"], true);
        assert_eq!(r["latest"]["version"], "0.6.10");
        assert_eq!(r["latest"]["notes"], "更新说明");
        assert_eq!(r["latest"]["published_at"], doc["published_at"]);
        assert_eq!(r["latest"]["page_url"], r["release_url"]);
        assert_eq!(super::release_info(&doc, "0.6.10", 0).unwrap()["update_available"], false);
        assert!(super::release_info(&serde_json::json!({"tag_name":"v0.6.10-rc"}), "0.6.4", 0).is_err());
    }
    use reqwest::Url;
    use std::io::Write;

    #[test]
    fn repost_images_are_scoped() {
        let html = r#"<div class="img-box" style="max-height:100%"><img
            src="https://wx4.sinaimg.cn/bmiddle/sample.jpg"></div>"#;
        assert!(super::repost_photo(html).is_some());
        for bad in ["wx4.sinaimg.cn.invalid", "wx4.sinaimg.cn@localhost", "localhost"] {
            assert!(super::repost_photo(&html.replace("wx4.sinaimg.cn",bad)).is_none());
        }
        assert!(super::repost_photo(&html.replace("img-box","avatar")).is_none());
    }

    #[test]
    fn douyin_router_item_and_share_id() {
        use super::{douyin_id, douyin_preview};
        assert_eq!(
            douyin_id("https://www.iesdouyin.com/share/video/7694639401728576802/?x=1").as_deref(),
            Some("7694639401728576802")
        );
        assert_eq!(douyin_id("https://www.douyin.com/video/7708578762359399345").as_deref(), Some("7708578762359399345"));
        assert!(douyin_id("https://v.douyin.com/Dbkq0FEvNWE/").is_none());
        let html = r#"<script>window._ROUTER_DATA = {"loaderData":{"video_(id)/page":{"videoInfoRes":{"item_list":[{"desc":"标题文案 #话题","create_time":1791547859,"author":{"nickname":"示例作者","unique_id":"12345"},"statistics":{"digg_count":202786,"comment_count":6472,"share_count":116405,"collect_count":35579},"video":{"duration":323334}}]}}}};</script>"#;
        let v = douyin_preview(html, "https://www.iesdouyin.com/share/video/1/").unwrap();
        assert_eq!(v["kind"], "douyin");
        assert_eq!(v["desc"], "标题文案 #话题");
        assert_eq!(v["author"], "示例作者");
        assert_eq!(v["author_uid"], "12345");
        assert_eq!(v["created"], 1791547859);
        assert_eq!(v["stats"]["like"], 202786);
        assert_eq!(v["stats"]["comment"], 6472);
        assert_eq!(v["stats"]["share"], 116405);
        assert_eq!(v["stats"]["collect"], 35579);
        assert_eq!(v["duration"], 323334);
        assert!(douyin_preview("<html>no router</html>", "https://x/").is_none());
    }
    #[test]
    fn tweet_id_and_oembed_text() {
        use super::{oembed_text, tweet_id};
        let id = tweet_id(&Url::parse("https://x.com/dotey/status/2130503882073665827").unwrap());
        assert_eq!(id.as_deref(), Some("2130503882073665827"));
        assert!(tweet_id(&Url::parse("https://x.com/dotey").unwrap()).is_none());
        assert!(tweet_id(&Url::parse("https://x.com/dotey/status/abc").unwrap()).is_none());
        let html = "<blockquote class=\"twitter-tweet\"><p lang=\"zh\" dir=\"ltr\">第一行<br><br>第二行 &amp; <a href=\"https://t.co/x\">t.co/x</a></p>&mdash; 宝玉 (@dotey) <a href=\"https://x.com/i/status/1\">date</a></blockquote>";
        let text = oembed_text(html);
        assert!(text.contains("第一行

第二行 & t.co/x"), "got: {text}");
        assert!(!text.contains("宝玉 (@dotey)"), "attribution must be dropped: {text}");
    }
    #[test]
    fn bilibili_bv_and_json() {
        use super::{bilibili_bv, bilibili_json};
        assert_eq!(
            bilibili_bv(&Url::parse("https://www.bilibili.com/video/BV1xfUfzmENR/?spm_id_from=x").unwrap()).as_deref(),
            Some("BV1xfUfzmENR")
        );
        assert!(bilibili_bv(&Url::parse("https://b23.tv/6huF8AJ").unwrap()).is_none());
        let doc: serde_json::Value = serde_json::from_str(r#"{"code":0,"data":{"bvid":"BV1xfUfzmENR","title":"示例标题","desc":"-","pic":"http://i1.hdslb.com/a.jpg","duration":59,"pubdate":1797840323,"owner":{"mid":1495235077,"name":"示例UP"},"stat":{"view":65526,"danmaku":33,"like":2633,"coin":205,"favorite":1903,"share":1986,"reply":373}}}"#).unwrap();
        let v = bilibili_json(&doc).unwrap();
        assert_eq!(v["kind"], "bilibili");
        assert_eq!(v["title"], "示例标题");
        assert_eq!(v["desc"], "");
        assert_eq!(v["author"], "示例UP");
        assert_eq!(v["author_uid"], "1495235077");
        assert_eq!(v["created"], 1797840323);
        assert_eq!(v["duration"], 59);
        assert_eq!(v["stats"]["view"], 65526);
        assert_eq!(v["stats"]["danmaku"], 33);
        assert_eq!(v["stats"]["like"], 2633);
        assert_eq!(v["stats"]["coin"], 205);
        assert_eq!(v["stats"]["favorite"], 1903);
        assert_eq!(v["stats"]["share"], 1986);
        assert_eq!(v["image"], "https://i1.hdslb.com/a.jpg");
        assert_eq!(v["url"], "https://www.bilibili.com/video/BV1xfUfzmENR");
        assert!(bilibili_json(&serde_json::json!({"code":-404})).is_none());
    }
    #[test]
    fn weibo_bid_path_handles_page_links() {
        use super::weibo_bid_path;
        let u = |s: &str| Url::parse(s).unwrap();
        // 常见形态
        assert_eq!(weibo_bid_path(&u("https://weibo.com/1134796120/R6MCXgkag")), Some("R6MCXgkag"));
        assert_eq!(weibo_bid_path(&u("https://weibo.com/status/R6MCXgkag")), Some("R6MCXgkag"));
        assert_eq!(weibo_bid_path(&u("https://m.weibo.cn/detail/5382265777684968")), Some("5382265777684968"));
        // 博文链接卡片的 url_long：weibo.com/p/<page_id>（page_id = 100000<uid>_<bid>）
        assert_eq!(weibo_bid_path(&u("https://weibo.com/p/1000002070213285_Ryw6Jwfd6")), Some("Ryw6Jwfd6"));
        // 其它 /p/ 页（不是博文：无下划线 bid）保持原样，由后面的字符检查拒绝
        assert_eq!(weibo_bid_path(&u("https://weibo.com/p/2327026000217157230")), Some("2327026000217157230"));
        assert_eq!(weibo_bid_path(&u("https://weibo.com/p/1000002070213285_x")), Some("1000002070213285_x"));
    }
    #[test]
    fn decode_body_restores_gzip_and_passes_through_plain() {
        let html = b"<meta property=\"og:title\" content=\"t\"><title>x</title>";
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(html).unwrap();
        let gz = enc.finish().unwrap();
        assert_eq!(decode_body("gzip", gz.clone()).unwrap(), html);
        assert_eq!(decode_body("x-gzip", gz).unwrap(), html);
        assert_eq!(decode_body("", html.to_vec()).unwrap(), html);
        assert_eq!(decode_body("identity", html.to_vec()).unwrap(), html);
        let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
        z.write_all(html).unwrap();
        assert_eq!(decode_body("deflate", z.finish().unwrap()).unwrap(), html);
    }
}
