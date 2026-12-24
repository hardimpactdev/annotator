use super::*;
use crate::testutil::temp_dir;
use reqwest::Client;

#[test]
fn only_local_annotation_endpoints() {
    let port = |s| LocalServer::port(&url::Url::parse(s).unwrap());
    assert_eq!(port("http://localhost:29703/annotations/"), Some(29703));
    assert_eq!(port("http://127.0.0.1/annotations"), Some(80));
    for url in [
        "https://127.0.0.1:29703/annotations",
        "http://example.test/annotations",
        "http://localhost/other",
        "http://localhost/annotations?x=1",
        "http://user@localhost/annotations",
    ] {
        assert_eq!(port(url), None);
    }
}

async fn post(client: &Client, url: &str, body: Value, code: u16) -> Value {
    let reply = client.post(url).json(&body).send().await.unwrap();
    assert_eq!(reply.status().as_u16(), code);
    if code == 204 {
        return Value::Null;
    }
    reply.json().await.unwrap()
}

#[tokio::test]
async fn claims_are_serial_and_deletions_are_permanent() {
    let home = temp_dir("http");
    let (server, base) = Running::fixture(home.clone()).await;
    let client = Client::new();
    let mut stream = client.get(format!("{base}/events")).send().await.unwrap();
    assert_eq!(stream.chunk().await.unwrap().unwrap(), "data: {}\n\n");
    let pin = json!({"id":"a","comment":"Fixture","screenshot":"image","claimedBy":"fake","number":8,"extra":42});
    let created = post(&client, &base, pin.clone(), 201).await;
    assert_eq!(created["data"]["number"], 1);
    assert!(created["data"].get("claimedBy").is_none());
    assert_eq!(stream.chunk().await.unwrap().unwrap(), "data: {}\n\n");
    let claim = format!("{base}/claim");
    let request = || {
        client
            .post(&claim)
            .json(&json!({"id":"a","claimHolder":"agent"}))
            .send()
    };
    let (one, two) = tokio::join!(request(), request());
    let mut codes = [
        one.unwrap().status().as_u16(),
        two.unwrap().status().as_u16(),
    ];
    codes.sort();
    assert_eq!(codes, [200, 409]);
    post(&client, &claim, json!({}), 204).await;
    post(&client, &base, json!({"id":"a","comment":"Edit"}), 409).await;
    post(
        &client,
        &format!("{base}/a/status"),
        json!({"status":"done"}),
        409,
    )
    .await;
    let complete = format!("{base}/complete");
    let conflict = post(&client, &complete, json!({"id":"a","claimHolder":"b"}), 409).await;
    assert_eq!(conflict["code"], "claim_holder_mismatch");
    let done = post(
        &client,
        &complete,
        json!({"id":"a","claimHolder":"agent","summary":"Updated"}),
        200,
    )
    .await;
    assert_eq!(done["data"]["extra"], 42);
    assert_eq!(done["data"]["status"], "done");
    let removed = client
        .delete(format!("{base}/a"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(removed["data"]["removedIds"], json!(["a"]));
    post(&client, &base, pin, 410).await;
    server.shutdown(QUIT_BUDGET).await;
    while stream.chunk().await.unwrap().is_some() {}
    std::fs::remove_dir_all(home).unwrap();
}

#[tokio::test]
async fn browser_checks_size_and_skills() {
    let home = temp_dir("browser");
    let (server, base) = Running::fixture(home.clone()).await;
    let client = Client::new();
    let origin = server.local.origin();
    for path in [
        "/annotations",
        "/annotations/events",
        "/health",
        "/skill",
        "/mcp",
    ] {
        for (header, value) in [
            ("Host", "attacker.test"),
            ("Origin", "https://foreign.test"),
            ("Sec-Fetch-Site", "cross-site"),
        ] {
            let response = client
                .get(format!("{origin}{path}"))
                .header(header, value)
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), 403);
        }
    }
    let reply = client
        .get(format!("{origin}/health"))
        .header("Origin", "https://localhost:5173")
        .send()
        .await
        .unwrap();
    assert_eq!(reply.headers()["annotator-claim-holders"], "1");
    assert_eq!(
        reply.headers()["access-control-allow-origin"],
        "https://localhost:5173"
    );
    let reply = client
        .post(&base)
        .body(vec![b'x'; 10 * 1024 * 1024 + 1])
        .send()
        .await
        .unwrap();
    assert_eq!(reply.status(), 413);
    for path in ["/skill", "/annotations/skill?mode=queue"] {
        let skill = client
            .get(format!("{origin}{path}"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(skill.contains(&base) && !skill.contains("{{PROJECT_ROOT}}"));
    }
    server.shutdown(QUIT_BUDGET).await;
    std::fs::remove_dir_all(home).unwrap();
}

#[tokio::test]
async fn reservations_questions_and_page_deletion() {
    let home = temp_dir("pages");
    let (server, base) = Running::fixture(home.clone()).await;
    let c = Client::new();
    let origin = server.local.origin();
    for id in ["web", "native"] {
        let mut item =
            json!({"id":id,"comment":"Fixture","pathname":"/","url":"https://site.test/"});
        if id == "native" {
            item["native"] = json!({"project":"app"});
        }
        post(&c, &base, item, 201).await;
    }
    let owner = json!({"id":"native","reservedBy":"processor"});
    post(&c, &format!("{origin}/reserve"), owner.clone(), 200).await;
    post(
        &c,
        &format!("{base}/unreserve"),
        json!({"id":"native","reservedBy":"other"}),
        409,
    )
    .await;
    let claim = format!("{origin}/claim");
    post(&c, &claim, json!({"project":"app"}), 204).await;
    post(&c, &format!("{base}/unreserve"), owner, 200).await;
    post(&c, &claim, json!({"project":"app"}), 200).await;
    post(
        &c,
        &format!("{origin}/release"),
        json!({"id":"native","summary":"Which?","question":true}),
        200,
    )
    .await;
    post(&c, &claim, json!({"project":"app"}), 204).await;
    let again = post(&c, &claim, json!({"id":"native"}), 200).await;
    assert!(again["data"].get("summary").is_none());
    let deleted = c
        .delete(format!("{base}?pathname=/&origin=https://site.test"))
        .send()
        .await
        .unwrap()
        .json::<Value>()
        .await
        .unwrap();
    assert_eq!(deleted["data"]["removedIds"], json!(["web"]));
    server.shutdown(QUIT_BUDGET).await;
    std::fs::remove_dir_all(home).unwrap();
}

async fn tool(url: &str, name: &str, args: Value, session: Option<&str>) -> Value {
    let mut request = Client::new()
        .post(url)
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/call",
        "params":{"name":format!("annotations_{name}"),"arguments":args}}));
    if let Some(id) = session {
        request = request.header("Mcp-Session-Id", id);
    }
    request.send().await.unwrap().json().await.unwrap()
}

fn data(reply: Value) -> Value {
    serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn mcp_claim_survives_restart() {
    let home = temp_dir("mcp");
    let (server, base) = Running::fixture(home.clone()).await;
    let url = format!("{}/mcp", server.local.origin());
    let client = Client::new();
    for request in [client.get(&url), client.delete(&url)] {
        assert_eq!(request.send().await.unwrap().status(), 405);
    }
    let init = client.post(&url).json(&json!({"jsonrpc":"2.0","id":"a","method":"initialize","params":{"protocolVersion":"2025-06-18"}})).send().await.unwrap();
    let session = init.headers()["mcp-session-id"]
        .to_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        init.json::<Value>().await.unwrap()["result"]["protocolVersion"],
        "2025-06-18"
    );
    let notification = client
        .post(&url)
        .json(&json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
        .send()
        .await
        .unwrap();
    assert_eq!(notification.status(), 202);
    let list = post(
        &client,
        &url,
        json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}),
        200,
    )
    .await;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 5);
    assert!(tools
        .iter()
        .all(|tool| tool["inputSchema"]["additionalProperties"] == false));
    for bad in [
        json!({"id":"../a"}),
        json!({"force":true}),
        json!({"holder":" "}),
        json!({"project":null}),
    ] {
        assert_eq!(
            tool(&url, "claim", bad, None).await["error"]["code"],
            -32602
        );
    }
    post(&client,&base,json!({"id":"events","native":{"project":"app"},"project":"other","comment":"Fixture","screenshot":"image"}),201).await;
    let list = data(tool(&url, "list", json!({"project":"app"}), None).await);
    assert_eq!(list[0]["id"], "events");
    assert!(list[0].get("screenshot").is_none());
    let get = data(
        tool(
            &url,
            "get",
            json!({"id":"events","includeScreenshot":true}),
            None,
        )
        .await,
    );
    assert_eq!(get["screenshot"], "image");
    assert_eq!(
        tool(&url, "claim", json!({}), None).await["result"]["isError"],
        true
    );
    let claimed = data(tool(&url, "claim", json!({}), Some(&session)).await);
    assert_eq!(claimed["claimedBy"], session);
    assert!(claimed.get("screenshot").is_none());
    let finish = json!({"id":"events","summary":"Updated"});
    for name in ["complete", "release"] {
        let error = tool(&url, name, finish.clone(), Some("another")).await;
        assert_eq!(error["result"]["isError"], true);
        assert!(error["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("409"));
    }
    let local = server.local.clone();
    server.shutdown(QUIT_BUDGET).await;
    let listener = local.bind().await.unwrap();
    let server = Running::start(local, listener).await.unwrap();
    let result = data(tool(&url, "complete", finish, Some(&session)).await);
    assert_eq!(result["status"], "done");
    server.shutdown(QUIT_BUDGET).await;
    std::fs::remove_dir_all(home).unwrap();
}

#[tokio::test]
async fn migrated_t3_store_reopens_after_restart() {
    let home = temp_dir("t3-store");
    let t3 = home.join(".t3/dev");
    std::fs::create_dir_all(&t3).unwrap();
    let records = json!([{"id":"kept","number":4,"comment":"Fixture","status":"in_progress","claimedBy":"agent"}]);
    std::fs::write(t3.join("annotations"), records.to_string()).unwrap();
    let client = Client::new();
    for _ in 0..2 {
        let (server, base) = Running::fixture(home.clone()).await;
        assert_eq!(server.local.store(), t3.join("annotations"));
        let list: Value = client
            .get(&base)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(list["data"][0]["id"], "kept");
        assert_eq!(list["data"][0]["claimedBy"], "agent");
        assert!(t3.join("annotations.d/.server.pid").exists());
        server.shutdown(QUIT_BUDGET).await;
    }
    assert!(t3.join("annotations.legacy").exists());
    assert!(!home.join(".annotator/annotations").exists());
    std::fs::remove_dir_all(home).unwrap();
}

#[tokio::test]
async fn trailing_slash_handoff_lists_and_claims() {
    let home = temp_dir("handoff");
    let (server, base) = Running::fixture(home.clone()).await;
    let settings = crate::settings::Settings {
        server_url: format!("{}/", base.replace("127.0.0.1", "localhost")),
        ..Default::default()
    };
    let url = settings.handoff_url();
    assert_eq!(url, base);
    let prompt = crate::projects::agent_prompt(&url, &crate::projects::Scope::All);
    assert!(prompt.contains(&base) && !prompt.contains(&format!("{base}/")));
    let client = Client::new();
    post(&client, &base, json!({"id":"a","comment":"Fixture"}), 201).await;
    let list: Value = client.get(&url).send().await.unwrap().json().await.unwrap();
    assert_eq!(list["data"][0]["id"], "a");
    let claimed = post(
        &client,
        &format!("{url}/claim"),
        json!({"id":"a","claimHolder":"agent"}),
        200,
    )
    .await;
    assert_eq!(claimed["data"]["status"], "in_progress");
    server.shutdown(QUIT_BUDGET).await;
    std::fs::remove_dir_all(home).unwrap();
}

#[tokio::test]
async fn route_named_ids_are_records() {
    let home = temp_dir("route-ids");
    let (server, base) = Running::fixture(home.clone()).await;
    let client = Client::new();
    for id in ["events", "skill"] {
        post(
            &client,
            &base,
            json!({"id":id,"comment":"Fixture","screenshot":format!("image-{id}")}),
            201,
        )
        .await;
    }
    let app =
        crate::annotations::AnnotationClient::new(url::Url::parse(&format!("{base}/")).unwrap());
    for id in ["events", "skill"] {
        let shot = tokio::time::timeout(Duration::from_secs(5), app.screenshot(id))
            .await
            .unwrap();
        assert_eq!(shot, Some(format!("image-{id}")));
    }
    for id in ["events", "skill"] {
        assert!(app.delete(id).await);
    }
    let list: Value = client
        .get(&base)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list["data"], json!([]));
    server.shutdown(QUIT_BUDGET).await;
    std::fs::remove_dir_all(home).unwrap();
}

#[tokio::test]
async fn quit_skips_queued_work() {
    let home = temp_dir("quit");
    let (server, base) = Running::fixture(home.clone()).await;
    let state = server.local.state();
    let lock = server.local.store().join(".server.pid");
    assert!(state.exists() && lock.exists());
    // Hold the store as a slow operation would, with requests queued behind it.
    let busy = server.server.hold().await;
    let client = Client::new();
    let queued: Vec<_> = (0..4)
        .map(|_| {
            let request = client.get(&base).send();
            tokio::spawn(async move { request.await.map(|r| r.status().as_u16()) })
        })
        .collect();
    sleep(Duration::from_millis(200)).await;
    tokio::spawn(async move {
        sleep(Duration::from_secs(1)).await;
        drop(busy);
    });
    let start = Instant::now();
    server.shutdown(QUIT_BUDGET).await;
    assert!(
        start.elapsed() < Duration::from_millis(1800),
        "{:?}",
        start.elapsed()
    );
    assert!(!state.exists() && !lock.exists());
    for request in queued {
        assert_eq!(request.await.unwrap().unwrap(), 503);
    }

    // A store that stays busy past the budget does not hold up quitting.
    let (server, _) = Running::fixture(home.clone()).await;
    let state = server.local.state();
    let busy = server.server.hold().await;
    let start = Instant::now();
    server.shutdown(QUIT_BUDGET).await;
    assert!(start.elapsed() < QUIT_BUDGET + Duration::from_secs(1));
    assert!(!state.exists());
    drop(busy);
    std::fs::remove_dir_all(home).unwrap();
}
