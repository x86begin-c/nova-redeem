#![forbid(unsafe_code)]
mod config;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use config::Settings;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

type Shared = Arc<Server>;
type Result<T> = std::result::Result<T, Fault>;
#[derive(Debug, Clone, Copy)]
struct Fault(u16, &'static str);
const DENIED: Fault = Fault(403, "请求来源或权限不符");
const LOGIN: Fault = Fault(401, "请先登录商家后台");
const INVALID: Fault = Fault(400, "请核对请求参数");
const UPSTREAM: Fault = Fault(502, "暂未收到平台结果，请查询状态或以原请求重试");
const RATE: Fault = Fault(429, "请求较多，请稍后再试");
const SESSION_SECONDS: u64 = 30 * 60;
impl IntoResponse for Fault {
    fn into_response(self) -> Response {
        (
            StatusCode::from_u16(self.0).unwrap_or(StatusCode::BAD_GATEWAY),
            Json(json!({"message":self.1})),
        )
            .into_response()
    }
}
struct Runtime {
    start: Instant,
    usage: HashMap<IpAddr, [u32; 3]>,
    sessions: HashMap<[u8; 32], Instant>,
}
struct Server {
    cfg: Settings,
    client: reqwest::Client,
    rt: Mutex<Runtime>,
}
fn field<'a>(h: &'a HeaderMap, k: &str) -> &'a str {
    h.get(k).and_then(|s| s.to_str().ok()).unwrap_or_default()
}
fn auth_token(h: &HeaderMap) -> [u8; 32] {
    let v = field(h, "cookie")
        .split(';')
        .find_map(|s| s.trim().strip_prefix("nova_redeem_ops="))
        .unwrap_or_default();
    Sha256::digest(v.as_bytes()).into()
}
fn guard(s: &Server, req: &Request) -> Result<()> {
    let h = req.headers();
    let host = field(h, "host");
    let (origin, ip) = if let Some(name) = &s.cfg.domain {
        if !name.eq_ignore_ascii_case(host)
            || field(h, "x-forwarded-proto") != "https"
            || h.get_all("x-nova-client-ip").iter().count() != 1
        {
            return Err(DENIED);
        }
        let ip = field(h, "x-nova-client-ip")
            .parse::<IpAddr>()
            .map_err(|_| DENIED)?;
        (format!("https://{name}"), ip.to_canonical())
    } else {
        if !["localhost", "127.0.0.1"]
            .iter()
            .any(|d| host == format!("{d}:{}", s.cfg.port))
        {
            return Err(DENIED);
        }
        (format!("http://{host}"), IpAddr::from([127, 0, 0, 1]))
    };
    if req.uri().query().is_some() {
        return Err(INVALID);
    }
    if req.method() != Method::POST {
        return Ok(());
    }
    let path = req.uri().path();
    let ops = path.starts_with("/ops/");
    let actual = field(h, "origin");
    if field(h, "x-nova-request") != "1" || ((ops || !actual.is_empty()) && actual != origin) {
        return Err(DENIED);
    }
    let group = if !ops {
        0
    } else if path == "/ops/api/login" {
        1
    } else {
        2
    };
    let mut rt = s.rt.lock().map_err(|_| DENIED)?;
    if rt.start.elapsed().as_secs() >= 60 {
        rt.start = Instant::now();
        rt.usage.clear();
        rt.sessions
            .retain(|_, t| t.elapsed().as_secs() < SESSION_SECONDS);
    }
    if rt.usage.len() >= 4096 && !rt.usage.contains_key(&ip) {
        return Err(RATE);
    }
    let n = &mut rt.usage.entry(ip).or_default()[group];
    *n = n.saturating_add(1);
    if *n > [120, 8, 160][group] {
        return Err(RATE);
    }
    Ok(())
}
async fn security(State(s): State<Shared>, req: Request, next: Next) -> Response {
    let mut out = match guard(&s, &req) {
        Ok(()) => next.run(req).await,
        Err(error) => error.into_response(),
    };
    for (k, v) in [
        ("referrer-policy", "no-referrer"),
        ("cache-control", "no-store"),
        ("x-frame-options", "DENY"),
        ("x-content-type-options", "nosniff"),
        (
            "permissions-policy",
            "camera=(), microphone=(), geolocation=()",
        ),
        (
            "content-security-policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
        ),
    ] {
        out.headers_mut().insert(k, HeaderValue::from_static(v));
    }
    out
}
async fn upstream(builder: reqwest::RequestBuilder) -> Result<(StatusCode, Json<Value>)> {
    let mut res = builder.send().await.map_err(|_| UPSTREAM)?;
    let status = res.status();
    if !(status.is_success() || status.is_client_error()) {
        return Err(UPSTREAM);
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| UPSTREAM)? {
        if buf.len() + chunk.len() > 1_048_576 {
            return Err(UPSTREAM);
        }
        buf.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&buf).map_err(|_| UPSTREAM)?;
    if !value.is_object() {
        return Err(UPSTREAM);
    }
    Ok((status, Json(value)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Claim {
    code: String,
    order_id: Option<String>,
}
async fn buyer(
    State(s): State<Shared>,
    Path(route): Path<String>,
    bytes: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    if !matches!(route.as_str(), "preview" | "redeem" | "status") {
        return Err(INVALID);
    }
    let claim: Claim = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let code = claim.code.trim().to_ascii_uppercase();
    if !(31..=38).contains(&code.len())
        || !code.bytes().all(|b| b == b'-' || b.is_ascii_alphanumeric())
        || claim.order_id.as_ref().is_some_and(|t| !uuid(t))
    {
        return Err(INVALID);
    }
    let payload = json!({"code":code,"orderId":claim.order_id});
    // 买家路由只传兑换请求体。禁止透传浏览器 Cookie、认证头或商家密钥。
    upstream(
        s.client
            .post(format!("{}/api/v1/cdk/{route}", s.cfg.base))
            .json(&payload),
    )
    .await
}
fn uuid(v: &str) -> bool {
    v.len() == 36
        && v.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
fn session_cookie(value: &str, secure: bool) -> Result<HeaderValue> {
    let sec = if secure { "; Secure" } else { "" };
    let life = if value.is_empty() { 0 } else { SESSION_SECONDS };
    HeaderValue::from_str(&format!(
        "nova_redeem_ops={value}; Path=/ops/; HttpOnly; SameSite=Strict; Max-Age={life}{sec}"
    ))
    .map_err(|_| DENIED)
}
fn session(s: &Server, h: &HeaderMap, route: &str, v: &Value) -> Result<Option<Response>> {
    let enabled = s.cfg.password.is_some();
    let mut rt = s.rt.lock().map_err(|_| DENIED)?;
    let token = auth_token(h);
    let remaining = rt
        .sessions
        .get(&token)
        .map(|t| SESSION_SECONDS.saturating_sub(t.elapsed().as_secs()))
        .unwrap_or(0);
    let signed = remaining > 0;
    if route == "session" {
        return Ok(Some(
            Json(json!({"enabled":enabled,"signed":signed,"brand":s.cfg.brand,"expiresIn":remaining})).into_response(),
        ));
    }
    if !enabled {
        return Err(DENIED);
    }
    if route == "logout" || route == "login" {
        let mut raw = String::new();
        if route == "login" {
            let input = v["password"].as_str().ok_or(INVALID)?;
            let digest: [u8; 32] = Sha256::digest(input.as_bytes()).into();
            if !bool::from(s.cfg.password.ok_or(DENIED)?.ct_eq(&digest)) {
                return Err(Fault(401, "商家密码有误"));
            }
            rt.sessions
                .retain(|_, t| t.elapsed().as_secs() < SESSION_SECONDS);
            rt.sessions.remove(&token);
            if rt.sessions.len() >= 16
                && let Some(oldest) = rt.sessions.iter().min_by_key(|(_, t)| **t).map(|(k, _)| *k)
            {
                rt.sessions.remove(&oldest);
            }
            raw = format!(
                "{:032x}{:032x}",
                rand::random::<u128>(),
                rand::random::<u128>()
            );
            rt.sessions
                .insert(Sha256::digest(raw.as_bytes()).into(), Instant::now());
        }
        if route == "logout" {
            rt.sessions.remove(&token);
        }
        let cookie = session_cookie(&raw, s.cfg.domain.is_some())?;
        return Ok(Some(
            ([(header::SET_COOKIE, cookie)], Json(json!({"ok":true}))).into_response(),
        ));
    }
    if !signed {
        return Err(LOGIN);
    }
    Ok(None)
}

// 仅允许按原幂等编号查摘要，不能从浏览器传任意上游路径、查询字符串或密钥。
fn lookup_id(v: &Value) -> Result<&str> {
    let fields = v.as_object().filter(|obj| obj.len() == 1).ok_or(INVALID)?;
    fields
        .get("request")
        .and_then(Value::as_str)
        .filter(|s| uuid(s))
        .ok_or(INVALID)
}

async fn ops(
    State(s): State<Shared>,
    Path(route): Path<String>,
    h: HeaderMap,
    bytes: Bytes,
) -> Result<Response> {
    let v: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if !v.is_object() {
        return Err(INVALID);
    }
    if let Some(response) = session(&s, &h, &route, &v)? {
        return Ok(response);
    }
    let base = format!("{}/openapi/v1", s.cfg.base);
    let builder = match route.as_str() {
        "me" | "plans" => s.client.get(format!("{base}/{route}")),
        "batch" => {
            let request = lookup_id(&v)?;
            s.client.get(format!("{base}/cdk-batches/{request}"))
        }
        "cdks" | "cdk-orders" => {
            let page = v["page"]
                .as_u64()
                .filter(|p| (1..=100_000).contains(p))
                .ok_or(INVALID)?;
            s.client.get(format!("{base}/{route}?limit=30&page={page}"))
        }
        "issue" | "control" => {
            let key = field(&h, "idempotency-key");
            if !uuid(key) {
                return Err(INVALID);
            }
            let path = if route == "issue" {
                "cdks"
            } else {
                "cdks/control"
            };
            s.client
                .post(format!("{base}/{path}"))
                .header("Idempotency-Key", key)
                .json(&v)
        }
        _ => return Err(DENIED),
    };
    let (status, Json(payload)) = upstream(builder.bearer_auth(&s.cfg.secret)).await?;
    if status == StatusCode::UNAUTHORIZED {
        return Err(Fault(403, "分销密钥已失效，请在服务器更新配置"));
    }
    Ok((status, Json(payload)).into_response())
}
async fn site(State(s): State<Shared>) -> Json<Value> {
    let mode = match upstream(s.client.get(format!("{}/redeem/site.json", s.cfg.base))).await {
        Ok((_, Json(v))) => match v["mode"].as_str() {
            Some("local") => "local",
            Some("sandbox") => "sandbox",
            _ => "unknown",
        },
        Err(_) => "unknown",
    };
    Json(json!({"brand":s.cfg.brand,"mode":mode}))
}
fn bundle(path: &str) -> Option<(&'static str, &'static [u8])> {
    const HTML: &str = "text/html; charset=utf-8";
    const CSS: &str = "text/css; charset=utf-8";
    const JS: &str = "text/javascript; charset=utf-8";
    Some(match path {
        "/" | "/redeem" | "/redeem/" => (HTML, include_bytes!("../public/index.html")),
        "/redeem/site.css" => (CSS, include_bytes!("../public/site.css")),
        "/redeem/site.js" => (JS, include_bytes!("../public/site.js")),
        "/redeem/mark.svg" | "/favicon.ico" => {
            ("image/svg+xml", include_bytes!("../public/mark.svg"))
        }
        "/redeem/ticket.svg" => ("image/svg+xml", include_bytes!("../public/ticket.svg")),
        "/ops" | "/ops/" => (HTML, include_bytes!("../ops/index.html")),
        "/ops/ops.css" => (CSS, include_bytes!("../ops/ops.css")),
        "/ops/ops.js" => (JS, include_bytes!("../ops/ops.js")),
        _ => return None,
    })
}
async fn files(uri: Uri) -> Response {
    match bundle(uri.path()) {
        Some((mime, data)) => ([(header::CONTENT_TYPE, mime)], data).into_response(),
        None => Fault(404, "未找到页面").into_response(),
    }
}
#[tokio::main]
async fn main() {
    if let Err(msg) = serve().await {
        eprintln!("启动失败，{msg}");
        std::process::exit(1)
    }
}
async fn serve() -> std::result::Result<(), &'static str> {
    let cfg = Settings::load()?;
    let port = cfg.port;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|_| "网络初始化失败")?;
    let s = Arc::new(Server {
        cfg,
        client,
        rt: Mutex::new(Runtime {
            start: Instant::now(),
            usage: HashMap::new(),
            sessions: HashMap::new(),
        }),
    });
    let app = Router::new()
        .route("/healthz", get(|| async { Json(json!({"ok":true})) }))
        .route("/redeem/site.json", get(site))
        .route(
            "/api/v1/cdk/{route}",
            post(buyer).layer(DefaultBodyLimit::max(1024)),
        )
        .route(
            "/ops/api/{route}",
            post(ops).layer(DefaultBodyLimit::max(16384)),
        )
        .fallback(get(files))
        .layer(middleware::from_fn_with_state(s.clone(), security))
        .with_state(s);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|_| "端口不可用")?;
    println!("兑换站已启动 http://127.0.0.1:{port}/");
    axum::serve(listener, app)
        .with_graceful_shutdown(stop())
        .await
        .map_err(|_| "本地服务异常结束")
}
async fn stop() {
    #[cfg(unix)]
    if let Ok(mut term) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
    {
        tokio::select! {_=term.recv()=>{},_=tokio::signal::ctrl_c()=>{}}
        return;
    }
    let _ = tokio::signal::ctrl_c().await;
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_files_are_explicit() {
        for path in [
            "/.env",
            "/.git/config",
            "/ops/../.env",
            "/redeem/../src/main.rs",
            "/src/main.rs",
            "/ops/.env",
        ] {
            assert!(bundle(path).is_none())
        }
        for path in ["/", "/redeem/", "/ops/", "/redeem/ticket.svg"] {
            assert!(bundle(path).is_some())
        }
    }
    #[test]
    fn ids() {
        assert!(uuid("00000000-0000-4000-8000-000000000000"));
        assert!(!uuid("hello"));
        assert!(!uuid("00000000-0000-4000-8000-00000000000/"))
    }
    #[test]
    fn batch_lookup_is_strict_and_read_only() {
        let id = "12345678-1234-4abc-9ef0-1234567890ab";
        assert_eq!(lookup_id(&json!({"request":id})).unwrap(), id);
        for bad in [
            json!({}),
            json!({"request":1}),
            json!({"request":"../cards"}),
            json!({"request":format!("{id}?page=2")}),
            json!({"request":id,"token":"x"}),
        ] {
            assert!(lookup_id(&bad).is_err());
        }
    }
    #[test]
    fn cookies() {
        let c = session_cookie("sample", true).unwrap();
        let v = c.to_str().unwrap();
        assert!(
            v.contains("HttpOnly; SameSite=Strict")
                && v.contains("Path=/ops/;")
                && v.ends_with("Secure")
        );
        assert!(
            session_cookie("", false)
                .unwrap()
                .to_str()
                .unwrap()
                .contains("Max-Age=0")
        );
    }
}
