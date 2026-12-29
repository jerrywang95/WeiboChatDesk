//! Read-only upstream requests. Only GETs retry. Business errors never mean end of history.
use reqwest::{blocking::Client, redirect::Policy};
use serde_json::Value;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Debug, PartialEq, Clone)]
pub enum Failure {
    Expired,
    Rejected,
    Network,
    RateLimited,
}
pub enum Query {
    History { count: u32, before: Option<String> },
    Members { all: bool },
    Nicks,
    Contacts,
}
type Result<T> = std::result::Result<T, Failure>;
fn decode(query: &Query, v: Value) -> Result<Value> {
    if v["error_code"] == 21301 || v["error_code"] == "21301" {
        return Err(Failure::Expired);
    }
    if matches!(query, Query::Contacts) {
        return if v["contacts"].is_array() {
            Ok(v)
        } else {
            Err(Failure::Rejected)
        };
    }
    if v["result"] != true && v["result"] != 1 && v["result"] != "true" && v["result"] != "1" {
        return Err(Failure::Rejected);
    }
    if matches!(query, Query::History { .. }) && !v["messages"].is_array() {
        return Err(Failure::Rejected);
    }
    if matches!(query, Query::Nicks) && !v["nick_infos"].is_array() {
        return Err(Failure::Rejected);
    }
    Ok(v)
}
/// 测试用的上游桩：按线程隔离（每个 #[test] 独立线程），默认不生效。
#[cfg(test)]
thread_local! {
    static TEST_HOOK: std::cell::RefCell<Option<Box<dyn FnMut(i64, &Query) -> Result<Value>>>> =
        const { std::cell::RefCell::new(None) };
}
#[cfg(test)]
pub(crate) fn set_test_hook(f: Box<dyn FnMut(i64, &Query) -> Result<Value>>) {
    TEST_HOOK.with(|h| *h.borrow_mut() = Some(f));
}
#[cfg(test)]
pub(crate) fn clear_test_hook() {
    TEST_HOOK.with(|h| *h.borrow_mut() = None);
}
#[cfg(test)]
fn test_hook(gid: i64, query: &Query) -> Option<Result<Value>> {
    TEST_HOOK.with(|h| h.borrow_mut().as_mut().map(|f| f(gid, query)))
}
pub struct Reader(Client);
impl Reader {
    pub fn new() -> Result<Self> {
        Client::builder().https_only(true).redirect(Policy::none())
          .user_agent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
          .build().map(Self).map_err(|_|Failure::Network)
    }
    pub fn get(&self, cookie: &str, gid: i64, query: Query) -> Result<Value> {
        #[cfg(test)]
        if let Some(r) = test_hook(gid, &query) {
            return r;
        }
        if cookie.is_empty() {
            return Err(Failure::Expired);
        }
        if gid <= 0 && !matches!(query, Query::Contacts) {
            return Err(Failure::Rejected);
        }
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .to_string();
        let mut params = vec![("source", "209678993".to_string()), ("t", ts.clone())];
        let (endpoint, timeout) = match &query {
            Query::History { count, before } => {
                params.extend([
                    ("id", gid.to_string()),
                    ("count", count.to_string()),
                    ("convert_emoji", "1".into()),
                    ("query_sender", "1".into()),
                ]);
                if let Some(mid) = before {
                    params.push(("max_mid", mid.clone()));
                }
                ("groupchat/query_messages", 15)
            }
            Query::Members { all } => {
                params.extend([
                    ("id", gid.to_string()),
                    ("is_pc", "1".into()),
                    ("query_member", "1".into()),
                    ("sort_by_jp", "1".into()),
                ]);
                if *all {
                    params.extend([
                        ("query_member_count", "5000".into()),
                        ("query_all_member", "1".into()),
                        ("group_ts", ts),
                    ]);
                } else {
                    params.push(("query_member_count", "20".into()));
                }
                ("query_group", 20)
            }
            Query::Nicks => {
                params.push(("gid", gid.to_string()));
                ("groupchat/query_nick", 15)
            }
            Query::Contacts => {
                params.extend([
                    ("special_source", "3".into()),
                    ("add_virtual_user", "3,4".into()),
                    ("is_include_group", "0".into()),
                    ("need_back", "0,0".into()),
                    ("is_include_folder", "1".into()),
                    ("count", "50".into()),
                ]);
                ("2/direct_messages/contacts", 15)
            }
        };
        let mut rate = false;
        for attempt in 0..4 {
            rate = false;
            let response = self
                .0
                .get(format!("https://api.weibo.com/webim/{endpoint}.json"))
                .header("Cookie", cookie)
                .header("Accept", "application/json, text/plain, */*")
                .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
                .header("Origin", "https://api.weibo.com")
                .header("Referer", "https://api.weibo.com/webim/")
                .header("Sec-Fetch-Dest", "empty")
                .header("Sec-Fetch-Mode", "cors")
                .header("Sec-Fetch-Site", "same-origin")
                .timeout(Duration::from_secs(timeout))
                .query(&params)
                .send();
            let mut base = 2u64;
            if let Ok(res) = response {
                let status = res.status();
                if status.is_success() {
                    if let Ok(bytes) = res.bytes() {
                        return decode(
                            &query,
                            serde_json::from_slice(&bytes).map_err(|_| Failure::Rejected)?,
                        );
                    }
                } else if status == 429 {
                    base = 4;
                    rate = true
                } else if !status.is_server_error() {
                    return Err(Failure::Rejected);
                }
            }
            if attempt != 3 {
                let jitter = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .subsec_micros()
                    % 500;
                std::thread::sleep(Duration::from_millis(
                    base.pow(attempt) * (1000 + u64::from(jitter)),
                ));
            }
        }
        Err(if rate {
            Failure::RateLimited
        } else {
            Failure::Network
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_empty_list_finishes_history() {
        let q = Query::History {
            count: 50,
            before: None,
        };
        assert!(decode(&q, json!({"result":true,"messages":[]})).is_ok());
        assert_eq!(
            decode(&q, json!({"result":false,"messages":[]})),
            Err(Failure::Rejected)
        );
        assert_eq!(decode(&q, json!({"result":true})), Err(Failure::Rejected));
        assert_eq!(
            decode(&q, json!({"error_code":21301})),
            Err(Failure::Expired)
        );
    }
}
