//! Native server; exits when the parent closes its private input pipe.
use axum::{
    body::Bytes,
    extract::{
        ws::{Message, WebSocketUpgrade},
        Path, Query, Request, State,
    },
    http::{header, Method, StatusCode},
    middleware::{self, Next},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use std::{
    io::{self, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tokio::sync::{broadcast, oneshot};
use wcd_core::service::{ChatService, Params};

type App = Arc<Server>;
struct Server {
    host: String,
    ticket: String,
    session: String,
    used: AtomicBool,
    service: ChatService,
    events: broadcast::Sender<String>,
}

async fn gate(State(app): State<App>, req: Request, next: Next) -> Response {
    let valid_host = req
        .headers()
        .get(header::HOST)
        .is_some_and(|h| h == app.host.as_str());
    let valid_origin = req
        .headers()
        .get(header::ORIGIN)
        .is_none_or(|o| o == format!("http://{}", app.host).as_str());
    if !valid_host || !valid_origin {
        return StatusCode::FORBIDDEN.into_response();
    }
    let mut response = if req.method() == Method::GET
        && req.uri().path() == app.ticket
        && !app.used.swap(true, Ordering::SeqCst)
    {
        let mut response = Redirect::to("/").into_response();
        response.headers_mut().insert(
            header::SET_COOKIE,
            format!("{}; HttpOnly; SameSite=Strict; Path=/", app.session)
                .parse()
                .unwrap(),
        );
        response
    } else {
        if !req
            .headers()
            .get_all(header::COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|s| s.split(';'))
            .any(|s| s.trim() == app.session)
        {
            return StatusCode::FORBIDDEN.into_response();
        }
        next.run(req).await
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
        .headers_mut()
        .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    response
}

async fn ws(State(app): State<App>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |mut socket| async move {
        let mut rx = app.events.subscribe();
        if socket
            .send(Message::Text(app.service.hello().to_string().into()))
            .await
            .is_err()
        {
            return;
        }
        loop {
            let message = tokio::select! {
                result=socket.recv()=>match result{
                    Some(Ok(Message::Text(s))) if s=="ping"=>r#"{"type":"pong"}"#.to_owned(),
                    Some(Ok(Message::Close(_)))|None|Some(Err(_))=>break,
                    _=>continue
                },
                event=rx.recv()=>match event{Ok(e)=>e,Err(_)=>break}
            };
            if socket.send(Message::Text(message.into())).await.is_err() {
                break;
            }
        }
    })
}

async fn api(
    State(app): State<App>,
    method: Method,
    Path(route): Path<String>,
    Query(params): Query<Params>,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Response {
    if route.split('/').next() == Some("official-stickers")
        && app.service.profile_name() != "preview"
    {
        return match tokio::task::spawn_blocking(move || {
            app.service.official(method, &route, &params, &body)
        })
        .await
        {
            Ok(Ok(resp)) => Json(resp).into_response(),
            _ => (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"官方收藏操作未确认，请在手机端核对账号与收藏列表。"})),
            )
                .into_response(),
        };
    }
    if matches!(route.split('/').next(), Some("favorites" | "stickers"))
        && app.service.profile_name() != "preview"
    {
        return match tokio::task::spawn_blocking(move || {
            app.service.collection(method, &route, &params, &body)
        })
        .await
        {
            Ok(Ok(resp)) => resp,
            _ => (
                StatusCode::BAD_REQUEST,
                Json(json!({"error":"图片无效或收藏操作失败"})),
            )
                .into_response(),
        };
    }
    if matches!(
        route.as_str(),
        "proxy" | "audio" | "media" | "video" | "fileinfo"
    ) {
        if method != Method::GET {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        return match tokio::task::spawn_blocking(move || {
            app.service.media(
                &route,
                &params,
                headers
                    .get(header::RANGE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default(),
            )
        })
        .await
        {
            Ok(Ok(resp)) => resp,
            _ => StatusCode::NOT_FOUND.into_response(),
        };
    }
    if matches!(
        route.as_str(),
        "send" | "recall" | "attitude" | "send/upload" | "send/sticker"
    ) {
        if method != Method::POST {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
        let payload = if route == "send/upload" {
            json!(params)
        } else {
            serde_json::from_slice(&body).unwrap_or_default()
        };
        return match tokio::task::spawn_blocking(move || app.service.write(&route, &payload, &body))
            .await
        {
            Ok((status, v)) => (status, Json(v)).into_response(),
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
    }
    let storage_route = route == "storage" || route == "storage/pick";
    let ai_route = route == "ai/settings";
    let write = matches!(
        route.as_str(),
        "read" | "quote_resolve" | "sync" | "ws_kick" | "files/open" | "files/settings" | "storage/clean" | "storage/clear-cache" | "view_state"
            | "profile-ai/update" | "history/start" | "history/task" | "history/page"
    ) || route == "groups/settings" && method == Method::POST;
    if storage_route || ai_route {
        if method != Method::GET && method != Method::POST {
            return StatusCode::METHOD_NOT_ALLOWED.into_response();
        }
    } else if write != (method == Method::POST) || method == Method::DELETE {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let payload = if method == Method::GET || body.is_empty() {
        Value::Null
    } else {
        let Ok(v) = serde_json::from_slice::<Value>(&body) else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        v
    };
    let route_msg = route.clone();
    let server = app.clone();
    let read = route == "read";
    match tokio::task::spawn_blocking(move || server.service.api(&route, params, payload)).await {
        Ok(Ok(value)) => {
            if read {
                let _ = app
                    .events
                    .send(json!({"type":"read","gid":value["gid"],"ts":value["ts"]}).to_string());
            }
            Json(value).into_response()
        }
        Ok(Err(err)) => {
            let message = if matches!(route_msg.as_str(), "files/open" | "storage" | "storage/pick" | "storage/clean" | "storage/usage" | "ai/settings" | "profile-ai/update" | "history/start" | "history/task" | "history/tasks" | "history/page") {
                err.to_string()
            } else {
                "请求不可用或参数有误".to_string()
            };
            (StatusCode::BAD_REQUEST, Json(json!({"error": message}))).into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
fn read_saved_port(dir: &std::path::Path) -> Option<u16> {
    std::fs::read_to_string(dir.join("desktop_port"))
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|p| *p >= 1024)
}
/// 旧版本每次启动都用随机端口，WebView2 的 localStorage 按 origin 分散在多个
/// `http://127.0.0.1:<端口>` 下。第一次启用固定端口时，从最新的 Local Storage
/// 文件里找出用得最多的那个端口，尽量把上一次会话的设置接回来。
fn previous_origin_port(dir: &std::path::Path) -> Option<u16> {
    let dir = dir.join("webview/EBWebView/Default/Local Storage/leveldb");
    let mut files: Vec<_> = std::fs::read_dir(&dir)
        .ok()?
        .filter_map(|e| e.ok())
        .filter(|e| e.metadata().map(|m| m.is_file()).unwrap_or(false))
        .collect();
    if files.is_empty() {
        return None;
    }
    files.sort_by_key(|e| e.metadata().and_then(|m| m.modified()).ok());
    let needle = b"http://127.0.0.1:";
    for file in files.iter().rev() {
        let Ok(bytes) = std::fs::read(file.path()) else {
            continue;
        };
        let mut counts: std::collections::HashMap<u16, usize> = std::collections::HashMap::new();
        let mut i = 0;
        while i + needle.len() <= bytes.len() {
            if &bytes[i..i + needle.len()] == needle {
                let start = i + needle.len();
                let mut j = start;
                while j < bytes.len() && bytes[j].is_ascii_digit() && j - start < 5 {
                    j += 1;
                }
                if let Ok(port) = std::str::from_utf8(&bytes[start..j])
                    .unwrap_or_default()
                    .parse::<u16>()
                {
                    if port >= 1024 {
                        *counts.entry(port).or_default() += 1;
                    }
                }
                i = j.max(start + 1);
            } else {
                i += 1;
            }
        }
        if let Some((port, _)) = counts.into_iter().max_by_key(|(_, n)| *n) {
            return Some(port);
        }
    }
    None
}
fn remember_port(dir: &std::path::Path, port: u16) {
    let tmp = dir.join("desktop_port.tmp");
    if std::fs::write(&tmp, port.to_string()).is_ok()
        && std::fs::rename(&tmp, dir.join("desktop_port")).is_err()
    {
        let _ = std::fs::remove_file(&tmp);
    }
}

fn token() -> io::Result<String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("random source unavailable"))?;
    Ok(bytes.iter().map(|n| format!("{n:02x}")).collect())
}
#[tokio::main(worker_threads = 2)]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let Some(root) = std::env::args_os().nth(1) else {
        return Err("missing root".into());
    };
    let mut line = String::new();
    io::stdin().read_line(&mut line)?;
    let request: Value = serde_json::from_str(&line)?;
    drop(line);
    let root = std::path::PathBuf::from(root);
    let events = broadcast::channel(128).0;
    let events_copy = events.clone();
    let root_for_service = root.clone();
    let service = tokio::task::spawn_blocking(move || {
        if request["action"] == "demo" {
            ChatService::create(&root_for_service.join("preview"))
        } else {
            ChatService::enter(&root_for_service, request, events_copy)
        }
    })
    .await??;
    let profile = service.profile_name();
    service.start_online();
    // 页面里大量偏好（主题/通知/黑名单/表情等）存在 WebView2 的 localStorage，
    // 而 localStorage 按 origin（含端口）隔离：每次随机端口都会读不到旧设置。
    // 为每个账号目录固定一个本机端口（被占用时才临时换，并记下新端口）。
    let state_dir = root.join(&profile);
    let stored = read_saved_port(&state_dir);
    let saved = stored.or_else(|| previous_origin_port(&state_dir));
    let listener = match saved {
        Some(port) => match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
            Ok(l) => l,
            Err(_) => tokio::net::TcpListener::bind("127.0.0.1:0").await?,
        },
        None => tokio::net::TcpListener::bind("127.0.0.1:0").await?,
    };
    let addr = listener.local_addr()?;
    if stored != Some(addr.port()) {
        let _ = std::fs::create_dir_all(&state_dir);
        remember_port(&state_dir, addr.port());
    }
    let ticket = format!("/open/{}", token()?);
    let url = format!("http://{addr}{ticket}");
    let state = Arc::new(Server {
        host: addr.to_string(),
        session: format!("desk_{}={}", addr.port(), token()?),
        ticket,
        used: AtomicBool::new(false),
        service,
        events,
    });
    let router = routes(state);
    let (tx, rx) = oneshot::channel();
    std::thread::spawn(move || {
        let _ = io::stdin().read_line(&mut String::new());
        let _ = tx.send(());
    });
    println!("{}", json!({"url":url,"profile":profile}));
    io::stdout().flush()?;
    tokio::select! {result=axum::serve(listener,router)=>result?,_ = rx=>()}
    Ok(())
}

fn routes(state: App) -> Router {
    Router::new()
        .route(
            "/",
            get(|| async { Html(include_str!("../../../../frontend/index.html")) }),
        )
        .route(
            "/assets/app.js",
            get(|| async {
                (
                    [(
                        header::CONTENT_TYPE,
                        "application/javascript; charset=utf-8",
                    )],
                    include_str!("../../../../frontend/app.js"),
                )
            }),
        )
        .route(
            "/assets/style.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../../../../frontend/style.css"),
                )
            }),
        )
        .route("/favicon.ico", get(|| async { StatusCode::NO_CONTENT }))
        .route("/healthz", get(|| async { "ok" }))
        .route("/ws", get(ws))
        .route(
            "/api/explain",
            post(
                |State(app): State<App>, Json(payload): Json<Value>| async move {
                    app.service.explain(payload)
                },
            ),
        )
        .route("/api/{*route}", get(api).post(api).delete(api))
        .fallback(|| async { StatusCode::FORBIDDEN })
        .layer(axum::extract::DefaultBodyLimit::max(100 * 1024 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), gate))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn account_http_isolated() {
        let tmp = tempfile::tempdir().unwrap();
        let events = broadcast::channel(32).0;
        let service=ChatService::enter(tmp.path(),json!({"action":"enter","uid":"12345","name":"测试者","cookie":"local-fixture","picked":[{"id":101,"name":"合成群"}]}),events.clone()).unwrap();
        let c = rusqlite::Connection::open(tmp.path().join("account-12345/messages.db")).unwrap();
        for (id, group, author, body) in [
            (1, 101, 12345, "@测试者 发送"),
            (2, 101, 12346, "@测试者 回复"),
            (3, 102, 12346, "@测试者 其他群"),
        ] {
            c.execute("INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at,saved_at) VALUES(?,?,?,'成员',?,?,?)",rusqlite::params![id.to_string(),group,author,body,1700000000000i64+id,1700000000000i64]).unwrap();
        }
        c.execute("UPDATE messages SET raw_json=? WHERE mid='1'",
            [r#"{"info":{"content":"原文[太阳] @成员"},"extra":42}"#]).unwrap();
        drop(c);
        // Run the production HTTP router without spawning external account workers.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let state = Arc::new(Server {
            host: addr.to_string(),
            ticket: "/open/test".into(),
            used: AtomicBool::new(false),
            session: "desk_test=abc".into(),
            service,
            events,
        });
        let server =
            tokio::spawn(async move { axum::serve(listener, routes(state)).await.unwrap() });
        tokio::task::spawn_blocking(move || {
            let client = reqwest::blocking::Client::builder()
                .timeout(std::time::Duration::from_secs(5))
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap();
            let base = format!("http://{addr}");
            let request = |path: &str| {
                client
                    .get(format!("{base}/api/{path}"))
                    .header("Cookie", "desk_test=abc")
            };
            let get = |path: &str| -> Value {
                let res = request(path).send().unwrap().error_for_status().unwrap();
                serde_json::from_reader(res).unwrap()
            };
            assert_eq!(
                client
                    .get(format!("{base}/api/bootstrap"))
                    .send()
                    .unwrap()
                    .status(),
                403
            );
            assert_eq!(
                client
                    .get(format!("{base}/open/test"))
                    .send()
                    .unwrap()
                    .status(),
                303
            );
            assert_eq!(
                client
                    .get(format!("{base}/open/test"))
                    .send()
                    .unwrap()
                    .status(),
                403
            );
            assert_eq!(
                request("bootstrap")
                    .header("Origin", "https://example.org")
                    .send()
                    .unwrap()
                    .status(),
                403
            );
            let boot = get("bootstrap");
            assert_eq!(boot["demo"], false);
            assert_eq!(boot["groups"][0]["total"], 2);
            assert_eq!(boot["send"]["own_uid"], 12345);
            assert!(!boot.to_string().contains("local-fixture"));
            let msgs = get("messages?gid=101");
            assert_eq!(msgs["items"].as_array().unwrap().len(), 2);
            assert_eq!(msgs["items"][0]["raw_text"], "原文[太阳] @成员");
            let raw_row = get("raw?gid=101&mid=1");
            assert_eq!(raw_row["raw_text"], "原文[太阳] @成员");
            assert_eq!(raw_row["raw_json"].as_str().unwrap().contains("\"extra\":42"), true);
            assert_eq!(request("raw?gid=101&mid=missing").send().unwrap().status(), 400);
            assert_eq!(request("raw?gid=101&mid=").send().unwrap().status(), 400);
            assert_eq!(
                get("bymids?mids=1,2,3")["items"].as_array().unwrap().len(),
                2
            );
            assert_eq!(get("search?gid=101&flags=at_me")["items"][0]["mid"], "2");
            assert_eq!(request("messages?gid=102").send().unwrap().status(), 400);
            for path in [
                "send",
                "recall",
                "attitude",
                "send/sticker",
                "send/upload?gid=101&sess=stale",
            ] {
                let res = client
                    .post(format!("{base}/api/{path}"))
                    .header("Cookie", "desk_test=abc")
                    .body(r#"{"gid":101,"sess":"stale","text":"test"}"#)
                    .send()
                    .unwrap();
                assert_eq!(res.status(), 409);
            }
        })
        .await
        .unwrap();
        server.abort();
    }
    #[test]
    fn remembers_ui_port_and_recovers_previous_origin() {
        let tmp = tempfile::tempdir().unwrap();
        let state = tmp.path();
        let ldb = state.join("webview/EBWebView/Default/Local Storage/leveldb");
        std::fs::create_dir_all(&ldb).unwrap();
        std::fs::write(
            ldb.join("000003.log"),
            b"x http://127.0.0.1:44444\x00wcd.theme http://127.0.0.1:44444\x00wcd.compact http://127.0.0.1:9999\x00z",
        )
        .unwrap();
        assert_eq!(previous_origin_port(state), Some(44444));
        assert_eq!(read_saved_port(state), None);
        remember_port(state, 44444);
        assert_eq!(read_saved_port(state), Some(44444));
    }
}
