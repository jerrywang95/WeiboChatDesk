//! Single-attempt authenticated writes. Never forward a session across a redirect.
use reqwest::{blocking::Client, redirect::Policy};
use serde_json::Value;
use std::{
    collections::HashMap,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Operation {
    Send,
    Recall,
    Attitude,
}
#[derive(Debug, PartialEq)]
pub enum Outcome {
    Accepted,
    Expired,
    Rejected,
    Unconfirmed,
}
use Operation::*;
use Outcome::*;

fn valid_id(v: &Value) -> bool {
    if let Some(s) = v.as_str() {
        let s = s.trim();
        return s.bytes().all(|b| b.is_ascii_digit()) && s.bytes().any(|b| b != b'0');
    }
    v.as_u64().is_some_and(|n| n > 0)
}

pub fn classify(op: Operation, status: u16, data: &Value) -> Outcome {
    let code = &data["error_code"];
    if code == 21301 || code == "21301" {
        return Expired;
    }
    if status >= 400 {
        return Rejected;
    }
    if !data.is_object() || !(200..300).contains(&status) {
        return if op == Send { Unconfirmed } else { Rejected };
    }
    let result = &data["result"];
    if op != Send {
        return if result == true || result == 1 || result == "true" || result == "True" {
            Accepted
        } else {
            Rejected
        };
    }
    let failed = result == false
        || result == 0
        || result
            .as_str()
            .is_some_and(|s| matches!(s.trim().to_lowercase().as_str(), "false" | "0"));
    if failed
        || !(code.is_null() || code == "" || code == 0 || code == "0")
        || (data["error"].as_str().is_some_and(|s| !s.is_empty())
            && result.is_null()
            && !valid_id(&data["id"]))
    {
        return Rejected;
    }
    if valid_id(&data["id"]) || valid_id(&data["mid"]) {
        Accepted
    } else {
        Unconfirmed
    }
}

pub fn post(
    op: Operation,
    cookie: &str,
    gid: i64,
    mut form: HashMap<String, String>,
) -> (Outcome, Value) {
    if cookie.is_empty() || gid <= 0 {
        return (Rejected, Value::Null);
    }
    form.insert("source".into(), "209678993".into());
    let endpoint = match op {
        Send => {
            form.insert("id".into(), gid.to_string());
            form.insert(
                "t".into(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
                    .to_string(),
            );
            "send_message"
        }
        Recall | Attitude => {
            form.insert("gid".into(), gid.to_string());
            if op == Recall {
                "recall"
            } else {
                "attitude"
            }
        }
    };
    let request = || -> reqwest::Result<_> {
        let client = Client::builder()
            .https_only(true)
            .redirect(Policy::none())
            .retry(reqwest::retry::never())
            .timeout(Duration::from_secs(if op == Send { 25 } else { 20 }))
            .build()?;
        let response=client.post(format!("https://api.weibo.com/webim/groupchat/{endpoint}.json"))
            .header("User-Agent","Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")
            .header("Accept","application/json, text/plain, */*")
            .header("Accept-Language","zh-CN,zh;q=0.9,en;q=0.8")
            .header("Origin","https://api.weibo.com")
            .header("Referer","https://api.weibo.com/chat")
            .header("Cookie",cookie).form(&form).send()?;
        let status = response.status().as_u16();
        let data = serde_json::from_slice(&response.bytes()?).unwrap_or(Value::Null);
        Ok((classify(op, status, &data), data))
    };
    request().unwrap_or((if op == Send { Unconfirmed } else { Rejected }, Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn ambiguous_writes() {
        for data in [
            json!({}),
            json!({"result":true}),
            json!({"id":"000"}),
            json!(null),
            json!([]),
        ] {
            assert_eq!(classify(Send, 200, &data), Unconfirmed)
        }
        assert_eq!(classify(Send, 302, &json!({"id":5})), Unconfirmed);
        assert_eq!(
            classify(Send, 200, &json!({"mid":"9007199254740999"})),
            Accepted
        );
        assert_eq!(
            classify(Send, 200, &json!({"result":"False","id":1})),
            Rejected
        );
        assert_eq!(
            classify(Send, 200, &json!({"error_code":5,"mid":1})),
            Rejected
        );
    }
    #[test]
    fn require_explicit_success() {
        for op in [Recall, Attitude] {
            assert_eq!(classify(op, 200, &json!({"id":123})), Rejected);
            assert_eq!(classify(op, 200, &json!({"result":true})), Accepted);
            assert_eq!(classify(op, 401, &json!({"error_code":21301})), Expired);
        }
    }
}
