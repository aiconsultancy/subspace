use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::ecdsa::{Signature, SigningKey, signature::Signer as _};
use subspace_client_route::{PrivateCa, Route};
use subspace_proxy_fixture::tls_destination_with_root;

use super::{Client, IssuesClient, IssuesSetupError, ServiceError, service_error};
use crate::{
    Cancellation, DeviceKeyError, DeviceKeySigner, SignerAdapter,
    issues::{CoreIssueFilters, CoreIssueTab},
};

struct Key(SigningKey);
impl DeviceKeySigner for Key {
    fn public_key(&self) -> Result<Vec<u8>, DeviceKeyError> {
        Ok(self
            .0
            .verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec())
    }
    fn sign(&self, message: Vec<u8>) -> Result<Vec<u8>, DeviceKeyError> {
        let signature: Signature = self.0.sign(&message);
        Ok(signature.to_bytes().to_vec())
    }
}

async fn client(reply: &'static [u8]) -> (IssuesClient, Arc<Mutex<Vec<Vec<u8>>>>) {
    let server = tls_destination_with_root("127.0.0.1", Some(reply)).await;
    let ca = PrivateCa::from_fingerprint(&server.ca_fingerprint).unwrap();
    let signer = Arc::new(SignerAdapter(Box::new(Key(SigningKey::from_slice(
        &[7; 32],
    )
    .unwrap()))));
    let certificate = subspace_api_client::device_token::certificate(signer.as_ref()).unwrap();
    let client = Client::with_device(
        &format!("https://{}", server.address),
        signer,
        &certificate,
        "https://api.example.test",
        Route::DirectVerified { ca: Some(ca) },
    )
    .unwrap();
    let captured = Arc::clone(&server.requests);
    (
        IssuesClient {
            client: Arc::new(client),
            cached_groups: Arc::new(Mutex::new(HashMap::new())),
            logins: Mutex::new(HashMap::new()),
        },
        captured,
    )
}

fn filters() -> CoreIssueFilters {
    CoreIssueFilters {
        tab: CoreIssueTab::All,
        project: None,
        state_kind: Some("started".into()),
        assigned_to_me: true,
        search: String::new(),
        include_archived: false,
    }
}

#[tokio::test]
async fn constructs_from_an_origin_and_calls_with_the_device_signer() {
    let response =
        b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"groupBy\":\"stateType\",\"groups\":[]}";
    let server = tls_destination_with_root("127.0.0.1", Some(response)).await;
    let key = Key(SigningKey::from_slice(&[7; 32]).unwrap());
    let signing = SignerAdapter(Box::new(Key(SigningKey::from_slice(&[7; 32]).unwrap())));
    let certificate = subspace_api_client::device_token::certificate(&signing).unwrap();
    let client = IssuesClient::new(
        format!("https://127.0.0.1:{}", server.address.port()),
        Some(server.ca_fingerprint.clone()),
        Box::new(key),
        certificate,
        "https://api.example.test".into(),
    )
    .unwrap();
    assert!(
        client
            .list_issues(filters(), Cancellation::new())
            .await
            .unwrap()
            .is_empty()
    );
    let requests = server.requests.lock().unwrap();
    let request = std::str::from_utf8(&requests[0]).unwrap();
    assert!(request.lines().any(|line| {
        line.to_ascii_lowercase()
            .starts_with("authorization: bearer ")
    }));
}

#[test]
fn transport_failures_keep_their_user_visible_meaning() {
    assert!(matches!(
        service_error(subspace_api_client::Error::Forbidden),
        ServiceError::AccessDenied
    ));
    assert!(matches!(
        service_error(subspace_api_client::Error::NotFound),
        ServiceError::NotFound
    ));
    assert!(matches!(
        service_error(subspace_api_client::Error::MissingRoot),
        ServiceError::MissingRoot
    ));
    assert!(matches!(
        service_error(subspace_api_client::Error::RootMismatch),
        ServiceError::RootMismatch
    ));
    assert!(matches!(
        service_error(subspace_api_client::Error::UnexpectedStatus(503)),
        ServiceError::Unknown
    ));
}

#[tokio::test]
async fn lists_and_loads_a_group_continuation() {
    let response = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"groupBy\":\"stateType\",\"groups\":[{\"stateId\":null,\"stateType\":\"started\",\"count\":2,\"items\":[],\"nextCursor\":\"next\"}],\"items\":[],\"nextCursor\":\"page-2\"}";
    let (client, captured) = client(response).await;
    let groups = client
        .list_issues(filters(), Cancellation::new())
        .await
        .unwrap();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].key, "started");
    assert_eq!(groups[0].next_cursor.as_deref(), Some("next"));
    let page = client
        .issue_page(
            filters(),
            "started".into(),
            Some("next".into()),
            Cancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(page.group_key, "started");
    assert!(page.items.is_empty());
    assert_eq!(page.next_cursor.as_deref(), Some("page-2"));
    let requests = captured.lock().unwrap();
    assert_eq!(
        requests.len(),
        2,
        "pagination must reuse cached group descriptor without refetching issue_groups"
    );
    let mut ids = std::collections::HashSet::new();
    for request in requests.iter() {
        let request = std::str::from_utf8(request).unwrap();
        let token = request
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("authorization")
                    .then_some(value.trim())
            })
            .unwrap()
            .strip_prefix("Bearer ")
            .unwrap();
        let claims = URL_SAFE_NO_PAD
            .decode(token.split('.').nth(1).unwrap())
            .unwrap();
        let claims: serde_json::Value = serde_json::from_slice(&claims).unwrap();
        assert!(ids.insert(claims["jti"].as_str().unwrap().to_owned()));
    }
    let first = std::str::from_utf8(&requests[0])
        .unwrap()
        .lines()
        .next()
        .unwrap();
    assert!(first.contains("assignee=me"));
    assert!(first.contains("stateType=started"));
    let continuation = std::str::from_utf8(&requests[1])
        .unwrap()
        .lines()
        .next()
        .unwrap();
    assert!(continuation.contains("cursor=next"));
}

#[tokio::test]
async fn cold_issue_page_fetches_groups_once_then_reuses_descriptor() {
    let response = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"groupBy\":\"stateType\",\"groups\":[{\"stateId\":null,\"stateType\":\"started\",\"count\":2,\"items\":[],\"nextCursor\":\"next\"}],\"items\":[],\"nextCursor\":\"page-3\"}";
    let (client, captured) = client(response).await;
    // Cold call without prior list_issues falls back to fetching groups once.
    client
        .issue_page(
            filters(),
            "started".into(),
            Some("page-1".into()),
            Cancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(captured.lock().unwrap().len(), 2);

    // Subsequent non-terminal page for the same group reuses the cached descriptor (1 request).
    client
        .issue_page(
            filters(),
            "started".into(),
            Some("page-2".into()),
            Cancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(captured.lock().unwrap().len(), 3);
}

#[tokio::test]
async fn cached_empty_page_revalidates_removed_group_with_or_without_cursor() {
    let response = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"groupBy\":\"stateType\",\"groups\":[],\"items\":[],\"nextCursor\":null}";
    let (client, captured) = client(response).await;
    let stale_group: subspace_api_client::model::IssueGroup = serde_json::from_value(
        serde_json::json!({"stateId": null, "stateType": "started", "count": 0, "items": [], "nextCursor": null}),
    )
    .unwrap();

    for cursor in [None, Some("page-2".to_owned())] {
        client
            .cached_groups
            .lock()
            .unwrap()
            .insert((None, "started".into()), stale_group.clone());
        assert!(matches!(
            client
                .issue_page(filters(), "started".into(), cursor, Cancellation::new())
                .await,
            Err(ServiceError::NotFound)
        ));
    }
    // Each call fetched the empty page (1) and revalidated issue_groups (2).
    assert_eq!(captured.lock().unwrap().len(), 4);
}

#[tokio::test]
async fn project_scoped_empty_page_revalidates_without_retrying_same_state_id() {
    let response = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"groupBy\":\"state\",\"groups\":[{\"stateId\":\"state-1\",\"stateType\":\"completed\",\"count\":0,\"items\":[],\"nextCursor\":null}],\"items\":[],\"nextCursor\":null}";
    let (client, captured) = client(response).await;
    let project_filters = || {
        let mut f = filters();
        f.project = Some("PRJ".into());
        f
    };
    let cached_group: subspace_api_client::model::IssueGroup = serde_json::from_value(
        serde_json::json!({"stateId": "state-1", "stateType": "started", "count": 0, "items": [], "nextCursor": null}),
    )
    .unwrap();
    client
        .cached_groups
        .lock()
        .unwrap()
        .insert((Some("PRJ".into()), "state-1".into()), cached_group);

    // State still exists with the same stateId selector: revalidates once without a duplicate
    // third page fetch even when unused stateType metadata changed.
    client
        .issue_page(
            project_filters(),
            "state-1".into(),
            None,
            Cancellation::new(),
        )
        .await
        .unwrap();
    assert_eq!(captured.lock().unwrap().len(), 2);

    // A deleted project state fails with NotFound both with and without a cursor.
    let deleted_group: subspace_api_client::model::IssueGroup = serde_json::from_value(
        serde_json::json!({"stateId": "state-deleted", "stateType": "started", "count": 0, "items": [], "nextCursor": null}),
    )
    .unwrap();
    for cursor in [None, Some("page-2".to_owned())] {
        client.cached_groups.lock().unwrap().insert(
            (Some("PRJ".into()), "state-deleted".into()),
            deleted_group.clone(),
        );
        assert!(matches!(
            client
                .issue_page(
                    project_filters(),
                    "state-deleted".into(),
                    cursor,
                    Cancellation::new(),
                )
                .await,
            Err(ServiceError::NotFound)
        ));
    }
    assert_eq!(captured.lock().unwrap().len(), 6);
}

#[tokio::test]
async fn empty_page_retries_once_when_revalidated_group_selector_changes() {
    let response = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"groupBy\":\"state\",\"groups\":[{\"stateId\":\"state-new\",\"stateType\":\"started\",\"count\":0,\"items\":[],\"nextCursor\":null}],\"items\":[],\"nextCursor\":null}";
    let (client, captured) = client(response).await;
    let mut project_filters = filters();
    project_filters.project = Some("PRJ".into());

    // Cached entry holds an outdated stateId under the requested group key;
    // revalidation observes fresh.state_id != group.state_id and retries once with state-new.
    let stale_selector: subspace_api_client::model::IssueGroup = serde_json::from_value(
        serde_json::json!({"stateId": "state-old", "stateType": "started", "count": 0, "items": [], "nextCursor": null}),
    )
    .unwrap();
    client
        .cached_groups
        .lock()
        .unwrap()
        .insert((Some("PRJ".into()), "state-new".into()), stale_selector);

    client
        .issue_page(
            project_filters,
            "state-new".into(),
            None,
            Cancellation::new(),
        )
        .await
        .unwrap();
    let requests = captured.lock().unwrap();
    assert_eq!(
        requests.len(),
        3,
        "changed selector after empty page must trigger one retry fetch"
    );
    assert!(
        std::str::from_utf8(&requests[0])
            .unwrap()
            .contains("stateId=state-old")
    );
    assert!(
        std::str::from_utf8(&requests[2])
            .unwrap()
            .contains("stateId=state-new")
    );
}

#[tokio::test]
async fn revocation_is_distinct_from_an_ordinary_refusal() {
    let response = b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}";
    let (client, _) = client(response).await;
    assert!(matches!(
        client.list_issues(filters(), Cancellation::new()).await,
        Err(ServiceError::DeviceRevoked)
    ));
}

#[test]
fn setup_names_each_invalid_part_of_the_identity() {
    let signer =
        || -> Box<dyn DeviceKeySigner> { Box::new(Key(SigningKey::from_slice(&[7; 32]).unwrap())) };
    let certificate = || {
        let signing = SignerAdapter(signer());
        subspace_api_client::device_token::certificate(&signing).unwrap()
    };
    let fingerprint = "A".repeat(64);
    let attempt = |origin: &str, ca: Option<String>| {
        IssuesClient::new(
            origin.into(),
            ca,
            signer(),
            certificate(),
            "https://api.example.test".into(),
        )
        .map(|_| ())
    };
    assert!(matches!(
        attempt("http://127.0.0.1:9", None),
        Err(IssuesSetupError::InsecureOrigin)
    ));
    assert!(matches!(
        attempt("https://api.example.test/api", None),
        Err(IssuesSetupError::InvalidOrigin)
    ));
    assert!(matches!(
        attempt("https://user@api.example.test", None),
        Err(IssuesSetupError::InvalidOrigin)
    ));
    assert!(matches!(
        attempt("https://api.example.test", Some("not-hex".into())),
        Err(IssuesSetupError::InvalidFingerprint)
    ));
    assert!(matches!(
        attempt("https://api.example.test", Some(fingerprint.clone())),
        Ok(())
    ));
}

#[tokio::test]
async fn an_unreachable_api_is_offline_without_losing_the_identity() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    drop(listener);
    let signer = Arc::new(SignerAdapter(Box::new(Key(SigningKey::from_slice(
        &[7; 32],
    )
    .unwrap()))));
    let certificate = subspace_api_client::device_token::certificate(signer.as_ref()).unwrap();
    let client = Client::with_device(
        &format!("https://{address}"),
        signer,
        &certificate,
        "https://api.example.test",
        Route::DirectVerified { ca: None },
    )
    .unwrap();
    let client = IssuesClient {
        client: Arc::new(client),
        cached_groups: Arc::new(Mutex::new(HashMap::new())),
        logins: Mutex::new(HashMap::new()),
    };
    assert!(matches!(
        client.list_issues(filters(), Cancellation::new()).await,
        Err(ServiceError::Offline)
    ));
}

#[tokio::test]
async fn reads_issue_fields_and_markdown_with_comments() {
    let response = br##"HTTP/1.1 200 OK
Connection: close

{"id":"issue-1","identifier":"SUB-1","projectId":"project-1","projectKey":"SUB","type":"issue","title":"Fixture issue","summary":null,"state":{"id":"state-1","name":"Started","type":"started"},"assignee":null,"owner":null,"priority":2,"estimate":null,"dueDate":null,"labels":[],"milestoneId":null,"parentId":null,"blocked":false,"archivedAt":null,"createdAt":"2026-11-01T12:00:00Z","updatedAt":"2026-11-01T12:00:00Z","version":1,"progress":null,"commentCount":0,"todoCounts":{"total":0,"done":0},"lastActivityAt":"2026-11-01T12:00:00Z","lastActivity":null,"relayedCrew":null,"provenance":null,"cycle":null,"cycleId":null,"pullRequestSummary":null,"description":"# Example","todos":[],"createdBy":null,"startedAt":null,"completedAt":null,"canceledAt":null,"archivedBy":null,"parent":null,"duplicateOf":null,"children":null,"relations":null,"items":[],"nextCursor":null}"##;
    // HTTP heads use CRLF; the JSON body is shared by the detail and comments routes.
    let response: &'static [u8] = Box::leak(
        String::from_utf8(response.to_vec())
            .unwrap()
            .replace('\n', "\r\n")
            .replace(
                r#""items":[]"#,
                r#""items":[{"id":"comment-1","issueId":"issue-1","parentCommentId":null,"body":"A comment","version":1,"actualAuthor":{"userId":"user-1","displayName":"Ada","isFormerMember":false,"kind":"human","agent":null},"createdAt":"2026-11-01T12:00:00Z","displayCreatedAt":"2026-11-01T12:00:00Z","editedAt":null,"deletedAt":null,"resolved":false,"resolvedBy":null,"resolvedAt":null,"replyCount":0,"hasReplies":false,"provenance":null,"relayedCrew":null}]"#,
            )
            .into_bytes()
            .into_boxed_slice(),
    );
    let (client, _) = client(response).await;
    let detail = client
        .issue_detail("SUB-1".into(), Cancellation::new())
        .await
        .unwrap();
    assert_eq!(detail.fields.title, "Fixture issue");
    assert_eq!(detail.description.as_deref(), Some("# Example"));
    assert_eq!(detail.comments.len(), 1);
    assert_eq!(detail.comments[0].body, "A comment");
}

#[tokio::test]
async fn managed_credential_keeps_its_password_secret() {
    let response = b"HTTP/1.1 200 OK\r\nDate: Sat, 10 Oct 2026 10:00:00 GMT\r\nConnection: close\r\n\r\n{\"account\":\"ada\",\"password\":\"sirc1.fixture-secret\",\"expiresAt\":\"2026-10-10T10:05:00Z\"}";
    let (client, captured) = client(response).await;
    let credential = client
        .irc_credential("ircs://irc.example.test:6697".into(), Cancellation::new())
        .await
        .unwrap();
    assert_eq!(credential.username(), "ada");
    assert_eq!(credential.password(), "sirc1.fixture-secret");
    assert!(!format!("{:?}", credential.login.password).contains("sirc1.fixture-secret"));
    assert!(credential.valid_for_seconds() > 0);
    let again = client
        .irc_credential("ircs://irc.example.test:6697".into(), Cancellation::new())
        .await
        .unwrap();
    assert_eq!(again.username(), "ada");
    assert_eq!(captured.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_forgotten_irc_login_is_not_reused_and_retrying_keeps_the_minimum_gap() {
    let response = b"HTTP/1.1 200 OK\r\nDate: Sat, 10 Oct 2026 10:00:00 GMT\r\nConnection: close\r\n\r\n{\"account\":\"ada\",\"password\":\"sirc1.fixture-secret\",\"expiresAt\":\"2026-10-10T10:05:00Z\"}";
    let (client, captured) = client(response).await;
    let endpoint = "ircs://irc.example.test:6697";
    client
        .irc_credential(endpoint.into(), Cancellation::new())
        .await
        .unwrap();
    client.forget_irc_login(endpoint.into()).unwrap();
    client.retry_irc_login(endpoint.into()).unwrap();
    assert!(matches!(
        client
            .irc_credential(endpoint.into(), Cancellation::new())
            .await,
        Err(ServiceError::RetryLater)
    ));
    assert_eq!(captured.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn lists_each_fleet_irc_server_once_with_desktops_network_id() {
    let response = br#"HTTP/1.1 200 OK
Connection: close

{"items":[{"id":"one","name":"One","channels":"","fleetId":"aurora","fleet":{"id":"aurora","slug":"aurora","name":"Aurora","ircHost":"irc.example.com","ircPort":6697,"ircTls":true}},{"id":"two","name":"Two","channels":"","fleetId":"boreal","fleet":{"id":"boreal","slug":"boreal","name":"Boreal","ircHost":"IRC.example.com","ircPort":6697,"ircTls":true}},{"id":"plain","name":"Plain","channels":"","fleetId":"plain","fleet":{"id":"plain","slug":"plain","name":"Plain","ircHost":"irc.example.org","ircPort":6667,"ircTls":false}}],"nextCursor":null}"#;
    let (client, captured) = client(response).await;
    let servers = client
        .irc_servers("user-ada".into(), Cancellation::new())
        .await
        .unwrap();
    assert_eq!(
        servers.len(),
        1,
        "a plaintext remote server is never listed"
    );
    let server = &servers[0];
    assert_eq!(server.name, "Aurora, Boreal");
    assert_eq!(server.endpoint, "ircs://irc.example.com:6697");
    assert_eq!(
        (server.host.as_str(), server.port, server.tls),
        ("irc.example.com", 6697, true)
    );
    let endpoint = subspace_irc_core::endpoint::Endpoint::parse(&server.endpoint).unwrap();
    assert_eq!(
        server.network_id,
        subspace_irc_core::managed::ids::network_id("user-ada", &endpoint).0
    );
    let requests = captured.lock().unwrap();
    let first = std::str::from_utf8(&requests[0])
        .unwrap()
        .lines()
        .next()
        .unwrap();
    assert!(first.contains("/me/initiatives"), "{first}");
}
