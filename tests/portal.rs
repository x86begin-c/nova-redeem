#![forbid(unsafe_code)]
// 在回环地址启动临时上游，验证浏览器、商家和平台之间的请求边界。
use axum::{
    Json, Router,
    body::Bytes,
    http::{HeaderMap, Uri},
    routing::any,
};
use serde_json::{Value, json};
use std::{
    net::TcpListener,
    process::{Child, Command, Stdio},
    time::Duration,
};
struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[tokio::test]
async fn public_proxy_and_merchant_sessions_are_isolated() {
    let upstream = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let origin = format!("http://{}", upstream.local_addr().unwrap());
    let token = format!(
        "nc_local_{:032x}{:032x}",
        rand::random::<u128>(),
        rand::random::<u128>()
    );
    let ops = format!("{:032x}", rand::random::<u128>());
    let expected = token.clone();
    let app = Router::new().fallback(any(move |uri: Uri, h: HeaderMap, payload: Bytes| {
        let expected = expected.clone();
        async move {
            assert!(h.get("cookie").is_none());
            if uri.path().starts_with("/api/v1/cdk/") {
                assert!(!h.contains_key("authorization") && !h.contains_key("x-api-key"));
                let v: Value = serde_json::from_slice(&payload).unwrap();
                assert!(v["code"].is_string());
                return Json(json!({"state":"unused","method":"demo","title":"测试商品"}));
            }
            assert_eq!(uri.path(), "/openapi/v1/cdks");
            assert!(
                h.get("authorization")
                    .is_some_and(|s| s == &format!("Bearer {expected}"))
            );
            assert!(h.contains_key("idempotency-key"));
            Json(json!({"code":0,"data":{"count":1}}))
        }
    }));
    let mock = tokio::spawn(async move { axum::serve(upstream, app).await.unwrap() });
    let port = TcpListener::bind(("127.0.0.1", 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let base = format!("http://127.0.0.1:{port}");
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_nova-redeem"));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let _service = Process(
        cmd.current_dir(env!("CARGO_MANIFEST_DIR").to_owned() + "/tests")
            .env("REDEEM_PORT", port.to_string())
            .env("NOVA_BASE", &origin)
            .env("REDEEM_NAME", "验收测试")
            .env("REDEEM_PUBLIC_HOST", "")
            .env("REDEEM_OPS_PASSWORD", &ops)
            .env("REDEEM_API_KEY", &token)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    for _ in 0..120 {
        if client.get(format!("{base}/healthz")).send().await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
    let post = |path: &str| {
        client
            .post(format!("{base}/{path}"))
            .header("Origin", &base)
            .header("X-Nova-Request", "1")
    };
    assert_eq!(
        client
            .get(format!("{base}/.env"))
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        post("ops/api/plans")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let login = post("ops/api/login")
        .json(&json!({"password":ops}))
        .send()
        .await
        .unwrap();
    assert_eq!(login.status(), 200);
    let cookie = login.headers()["set-cookie"]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let buyer = post("api/v1/cdk/preview")
        .header("Cookie", cookie)
        .header("Authorization", "Bearer ignored-from-browser")
        .json(&json!({"code":"TEST-ABCDE-ABCDE-ABCDE-ABCDE-ABCDE"}))
        .send()
        .await
        .unwrap();
    assert_eq!(buyer.status(), 200);
    let res = buyer.json::<Value>().await.unwrap();
    assert_eq!(res["state"], "unused");
    let signed = |p: &str| post(p).header("Cookie", cookie).json(&json!({"count":1}));
    assert_eq!(signed("ops/api/issue").send().await.unwrap().status(), 400);
    assert_eq!(signed("ops/api/orders").send().await.unwrap().status(), 403);
    let result = signed("ops/api/issue")
        .header("Idempotency-Key", "07af06cc-195f-4755-bacf-ef5ef39eae94")
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), 200);
    let data = result.json::<Value>().await.unwrap();
    assert_eq!(data["data"]["count"], 1);
    assert!(!data.to_string().contains(&token));
    assert_eq!(signed("ops/api/logout").send().await.unwrap().status(), 200);
    assert_eq!(signed("ops/api/plans").send().await.unwrap().status(), 401);
    mock.abort();
}
