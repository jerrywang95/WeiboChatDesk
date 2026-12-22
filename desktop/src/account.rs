//! Native sign-in. Only the display projection may cross the WebView boundary.
use reqwest::{blocking::Client, redirect::Policy};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const FAILED: &str = "微博暂时无法验证账号或获取群列表，请检查网络后重试。";
const EXPIRED: &str = "登录已失效";
const CONFIG: &str = "无法读取此账号的本地配置，请检查数据目录。";
type Result<T> = std::result::Result<T, &'static str>;

pub struct Account {
    uid: String,
    name: String,
    groups: Vec<(String, Value)>,
    cookie: String,
}

fn id(v: &Value) -> Option<String> {
    let n = match v.as_str() {
        Some(s) if s.bytes().all(|c| c.is_ascii_digit()) => s.parse::<i64>().ok()?,
        _ => v.as_i64()?,
    };
    (n > 0).then(|| n.to_string())
}

fn check(data: Value) -> Result<Value> {
    if !data.is_object() {
        return Err(FAILED);
    }
    match &data["error_code"] {
        Value::Null => Ok(data),
        n if n == 0 || n == "0" => Ok(data),
        n if n == 21301 || n == "21301" => Err(EXPIRED),
        _ => Err(FAILED),
    }
}

pub fn identify(cookie: String) -> Result<Option<Account>> {
    identify_at("https://api.weibo.com/webim", cookie, true)
}

/// 真实入口固定 `https://api.weibo.com/webim`；独立测试用本地模拟接口走同一套解析 / 过期判断。
fn identify_at(base: &str, cookie: String, https_only: bool) -> Result<Option<Account>> {
    let client = Client::builder()
        .https_only(https_only)
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20))
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
        .build()
        .map_err(|_| FAILED)?;
    let root = base.trim_end_matches('/');
    let result = load(&cookie, |path| {
        let response = client
            .get(format!("{root}/{path}"))
            .header("Referer", "https://api.weibo.com/chat")
            .header("Cookie", &cookie)
            .send()
            .map_err(|_| FAILED)?;
        if response.status() != 200 {
            return Err(FAILED);
        }
        response.json().map_err(|_| FAILED)
    });
    match result {
        Err(EXPIRED) => Ok(None),
        other => other.map(Some),
    }
}

fn load(cookie: &str, mut get: impl FnMut(&str) -> Result<Value>) -> Result<Account> {
    let t = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| FAILED)?
        .as_millis();
    let info = check(get(&format!(
        "query_primary_info.json?source=209678993&t={t}"
    ))?)?;
    let profile = &info["profile"];
    if profile["id"].is_null() {
        return Err(EXPIRED);
    }
    let uid = id(&profile["id"]).ok_or(FAILED)?;
    let name = profile["screen_name"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let mut data = check(get("groupchat/query_join_groups.json?source=209678993")?)?;
    if data["join_groups"].is_null() {
        return Err(EXPIRED);
    }
    let mut seen = HashSet::new();
    let groups = data["join_groups"]
        .as_array_mut()
        .ok_or(FAILED)?
        .drain(..)
        .filter_map(|g| Some((id(&g["id"])?, g)))
        .filter(|(k, _)| seen.insert(k.clone()))
        .collect();
    Ok(Account {
        uid,
        name,
        groups,
        cookie: cookie.to_owned(),
    })
}

impl Account {
    pub fn uid(&self) -> &str {
        &self.uid
    }

    pub fn view(&self, home: &Path) -> Result<Value> {
        let path = home
            .join(format!("account-{}", self.uid))
            .join("config.json");
        let config: Value = match fs::read(path) {
            Ok(bytes) => {
                serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
                    .map_err(|_| CONFIG)?
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => json!({}),
            _ => return Err(CONFIG),
        };
        if !config.is_object() || config.get("watched_gids").is_some_and(|v| !v.is_array()) {
            return Err(CONFIG);
        }
        let saved: Vec<_> = config["watched_gids"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| id(v).ok_or(CONFIG))
            .collect::<Result<_>>()?;
        let groups: Vec<_> = self
            .groups
            .iter()
            .map(|(k, g)| {
                json!({
                    "id":k,"name":g["name"].as_str().filter(|s|!s.is_empty()).unwrap_or(k),
                    "count":id(&g["member_count"]).and_then(|s|s.parse::<i64>().ok()).unwrap_or(0),
                    "selected":saved.contains(k)
                })
            })
            .collect();
        Ok(json!({"name":self.name,"account":self.uid,"groups":groups,"saved":saved}))
    }

    pub fn enter(self, ids: Vec<String>) -> Result<Value> {
        let mut seen = HashSet::new();
        let mut picked = Vec::new();
        for k in ids {
            if seen.insert(k.clone()) {
                let (_, g) = self
                    .groups
                    .iter()
                    .find(|(key, _)| *key == k)
                    .ok_or("所选群聊不可用")?;
                picked.push(g);
            }
        }
        if picked.is_empty() {
            return Err("请至少选择一个群");
        }
        Ok(
            json!({"action":"enter","uid":self.uid,"name":self.name,"cookie":self.cookie,"picked":picked,"joined":self.groups.iter().map(|(_,v)|v).collect::<Vec<_>>()}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Account {
        load("private-ticket",|p|Ok(if p.starts_with("query_primary"){
            json!({"profile":{"id":"123","screen_name":"test"}})
        }else{
            json!({"join_groups":[{"id":1,"private":"internal"},{"id":"01"},{"id":-1},{"id":"2","name":"二","member_count":"3"}]})
        })).unwrap()
    }
    #[test]
    fn projection() {
        let tmp = tempfile::tempdir().unwrap();
        let folder = tmp.path().join("account-123");
        fs::create_dir(&folder).unwrap();
        fs::write(folder.join("config.json"), r#"{"watched_gids":[2,9]}"#).unwrap();
        let v = fixture().view(tmp.path()).unwrap();
        assert_eq!(v["saved"], json!(["2", "9"]));
        assert_eq!(
            v["groups"],
            json!([{"id":"1","name":"1","selected":false,"count":0},{"id":"2","name":"二","selected":true,"count":3}])
        );
        assert!(!v.to_string().contains("private"));
    }
    #[test]
    fn selection() {
        assert!(fixture().enter(vec![]).is_err());
        assert!(fixture().enter(vec!["1".into(), "3".into()]).is_err());
        let v = fixture()
            .enter(vec!["2".into(), "1".into(), "2".into()])
            .unwrap();
        assert_eq!(v["picked"].as_array().unwrap().len(), 2);
        assert_eq!(v["picked"][1]["private"], "internal");
        assert_eq!(v["cookie"], "private-ticket");
    }
    #[test]
    fn invalid() {
        for (v, err) in [
            (json!({"error_code":21301}), EXPIRED),
            (json!({"profile":{"id":"../1"}}), FAILED),
            (json!({"error_code":5}), FAILED),
        ] {
            assert_eq!(load("", |_| Ok(v.clone())).err(), Some(err));
        }
    }

    #[test]
    fn identify_via_mock_http_interface() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        fn serve(
            primary: &'static str,
            groups: &'static str,
            seen_cookie: std::sync::Arc<std::sync::Mutex<Vec<String>>>,
        ) -> u16 {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            std::thread::spawn(move || {
                for _ in 0..2 {
                    let Ok((mut sock, _)) = listener.accept() else {
                        break;
                    };
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 1024];
                    while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                        match sock.read(&mut tmp) {
                            Ok(0) | Err(_) => break,
                            Ok(n) => buf.extend_from_slice(&tmp[..n]),
                        }
                    }
                    let req = String::from_utf8_lossy(&buf).to_string();
                    if let Some(line) = req
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("cookie:"))
                    {
                        seen_cookie.lock().unwrap().push(line.trim().to_string());
                    }
                    let body = if req.starts_with("GET /webim/query_primary_info") {
                        primary
                    } else {
                        groups
                    };
                    let out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                    let _ = sock.write_all(out.as_bytes());
                }
            });
            port
        }
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let port = serve(
            r#"{"profile":{"id":"00123","screen_name":"模拟账号"}}"#,
            r#"{"join_groups":[{"id":"55","name":"测试群","member_count":3}]}"#,
            seen.clone(),
        );
        let acct = identify_at(
            &format!("http://127.0.0.1:{port}/webim"),
            "SUB=fake-ticket".into(),
            false,
        )
        .unwrap()
        .expect("identified");
        assert_eq!(acct.uid(), "123");
        let v = acct.enter(vec!["55".into()]).unwrap();
        assert_eq!(v["uid"], "123");
        assert_eq!(v["name"], "模拟账号");
        assert_eq!(v["cookie"], "SUB=fake-ticket");
        assert!(seen
            .lock()
            .unwrap()
            .iter()
            .all(|c| c.contains("SUB=fake-ticket")));

        let seen2 = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let port2 = serve(r#"{"error_code":21301}"#, "{}", seen2);
        let expired = identify_at(
            &format!("http://127.0.0.1:{port2}/webim"),
            "SUB=expired".into(),
            false,
        )
        .unwrap();
        assert!(
            expired.is_none(),
            "Cookie 失效必须返回 None，不得当作其他账号进入"
        );
    }

    #[test]
    fn simulated_switch_identity_mismatch_is_rejected() {
        use crate::accounts;
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut sock, _)) = listener.accept() else {
                    break;
                };
                let mut buf = Vec::new();
                let mut tmp = [0u8; 1024];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match sock.read(&mut tmp) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&tmp[..n]),
                    }
                }
                let req = String::from_utf8_lossy(&buf).to_string();
                let body = if req.starts_with("GET /webim/query_primary_info") {
                    r#"{"profile":{"id":"456","screen_name":"实际账号B"}}"#
                } else {
                    r#"{"join_groups":[{"id":"55","name":"测试群"}]}"#
                };
                let out = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(out.as_bytes());
            }
        });
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let mut reg = accounts::Registry::default();
        reg.upsert("123", "账号A", accounts::LEGACY_PROFILE);
        reg.save(home).unwrap();
        let cfg_dir = home.join("account-123");
        fs::create_dir_all(&cfg_dir).unwrap();
        fs::write(cfg_dir.join("config.json"), r#"{"watched_gids":[55]}"#).unwrap();
        let acct = identify_at(
            &format!("http://127.0.0.1:{port}/webim"),
            "SUB=fake".into(),
            false,
        )
        .unwrap()
        .unwrap();
        assert_eq!(acct.uid(), "456");
        assert!(!accounts::identity_matches(Some("123"), acct.uid()));
        // 不一致时主流程在 view/note_account/pending 之前中止：清单与原配置必须保持不变
        assert_eq!(reg.find("123").unwrap().profile, accounts::LEGACY_PROFILE);
        assert!(reg.find("456").is_none());
        assert_eq!(
            fs::read_to_string(cfg_dir.join("config.json")).unwrap(),
            r#"{"watched_gids":[55]}"#
        );
        let loaded = accounts::Registry::load(home);
        assert_eq!(loaded.accounts.len(), 1);
        assert_eq!(loaded.find("123").unwrap().name, "账号A");
    }
}
