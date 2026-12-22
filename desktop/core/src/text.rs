use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

macro_rules! pattern {
    ($name:ident,$re:literal) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($re).unwrap());
    };
}
pattern!(SEP, r"\r?\n?\s*[-–—](\s*[-–—]){2,}\s*\r?\n?");
pattern!(AUTHOR, r"^@([^\s:：@]{1,30})[:：]\s*");
pattern!(TITLE, r"(?m)^#\s*(.+?)\s*[（(]\s*uid\s*=\s*(\d+)\s*[)）]");
pattern!(META, r"(?m)^>\s*(.*)$");
pattern!(CREATED, r"创建于\s*([0-9-]+)");
pattern!(UPDATED, r"最后更新：\s*([0-9-]+)");
pattern!(TOTAL, r"累计消息：\s*([0-9,]+)");
pattern!(INTRO, r"\*\*简介\*\*[：:]\s*([^\n]*)");
pattern!(SECTION, r"(?m)^##\s+(.+?)\s*$");

fn brackets(text: &str) -> Option<(&str, &str)> {
    let text = text.strip_prefix('「')?;
    let mut level = 0;
    for (i, ch) in text.char_indices() {
        match ch {
            '「' => level += 1,
            '」' if level == 0 => return Some((&text[..i], &text[i + ch.len_utf8()..])),
            '」' => level -= 1,
            _ => (),
        }
    }
    None
}
fn reply(rest: &str) -> &str {
    SEP.find(rest)
        .map(|m| &rest[m.end()..])
        .unwrap_or(rest)
        .trim()
}
fn nested(text: &str, depth: usize) -> Value {
    let text = text.trim();
    if depth > 8 {
        return json!({"text":text,"author":"","quote":null});
    }
    let (author, body) = AUTHOR
        .captures(text)
        .map(|c| (c.get(1).unwrap().as_str(), &text[c.get(0).unwrap().end()..]))
        .unwrap_or(("", text));
    if let Some((inner, rest)) = brackets(body) {
        let own = reply(rest);
        let quote = nested(inner, depth + 1);
        if own.is_empty() {
            return quote;
        }
        return json!({"text":own,"author":author,"quote":quote});
    }
    json!({"text":body.trim(),"author":author,"quote":null})
}
pub fn parse(text: &str) -> Value {
    let t = text.trim_start();
    if let Some((inner, rest)) = brackets(t) {
        return json!({"own":reply(rest),"quote":nested(inner,1)});
    }
    if t.starts_with('「') {
        if let Some(sep) = SEP.find(t) {
            let tail = t[sep.end()..].trim();
            if !tail.is_empty() {
                return json!({"own":tail,"quote":nested(&t[..sep.start()],1)});
            }
        }
    }
    json!({"own":text,"quote":null})
}
pub fn compose(quoted: &str, own: &str, author: &str) -> Result<String, &'static str> {
    let (quoted, own, author) = (quoted.trim(), own.trim(), author.trim());
    if quoted.is_empty() {
        return Err("被引用的消息没有可复制的正文");
    }
    if own.is_empty() {
        return Err("回复内容不能为空");
    }
    let mention = if author.is_empty() || own.starts_with(&format!("@{author}")) {
        String::new()
    } else {
        format!("@{author} ")
    };
    Ok(format!(
        "「{quoted}」\n{}-\n{mention}{own}",
        "- ".repeat(14)
    ))
}

fn capture<'a>(re: &Regex, text: &'a str) -> &'a str {
    re.captures(text)
        .and_then(|m| m.get(1))
        .map(|m| m.as_str().trim())
        .unwrap_or("")
}
pub fn profile(text: &str, fallback: &str) -> Value {
    let (name, uid) = TITLE
        .captures(text)
        .map(|m| {
            (
                m.get(1).unwrap().as_str().trim(),
                m.get(2).unwrap().as_str(),
            )
        })
        .unwrap_or((fallback, fallback));
    let meta = capture(&META, text);
    let total = capture(&TOTAL, meta)
        .replace(',', "")
        .parse::<u64>()
        .unwrap_or_default();
    let mut sections = vec![];
    let mut marks = SECTION.captures_iter(text).peekable();
    while let Some(section) = marks.next() {
        let start = section.get(0).unwrap().end();
        let end = marks
            .peek()
            .map(|m| m.get(0).unwrap().start())
            .unwrap_or(text.len());
        let body = text[start..end].trim();
        if !body.is_empty() {
            sections.push(json!({"title":section[1].trim(),"body":body}));
        }
    }
    let mut highlights = vec![];
    for prefix in ["档案卡", "特征"] {
        if let Some(s) = sections
            .iter()
            .find(|s| s["title"].as_str().unwrap().starts_with(prefix))
        {
            highlights = s["body"]
                .as_str()
                .unwrap()
                .lines()
                .filter_map(|l| l.trim().strip_prefix("- ").map(str::trim))
                .take(3)
                .collect();
            if !highlights.is_empty() {
                break;
            }
        }
    }
    json!({"uid":uid,"name":name,"created":capture(&CREATED,meta),"last_update":capture(&UPDATED,meta),
        "total":total,"intro":capture(&INTRO,text),"highlights":highlights,"sections":sections})
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip() {
        let reply = compose("@甲：「@乙:原文」\n———\n评论", "回复", "甲").unwrap();
        let v = parse(&reply);
        assert_eq!(v["own"], "@甲 回复");
        assert_eq!(v["quote"]["author"], "甲");
        assert_eq!(v["quote"]["quote"]["text"], "原文");
        assert_eq!(parse("「截断\n- - -\n回复")["own"], "回复");
        assert!(compose(" ", "a", "").is_err());
    }
    #[test]
    fn card() {
        let p = profile(
            "# 名字（uid=12345）\n> 累计消息：1,234\n## 特征\n- 内容\n## 档案卡\n- 甲\n- 乙",
            "0",
        );
        assert_eq!(p["uid"], "12345");
        assert_eq!(p["total"], 1234);
        assert_eq!(p["highlights"], json!(["甲", "乙"]));
    }
}
