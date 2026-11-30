use super::{client, package_reads::discovery_reply, serve, token};
use serde_json::json;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

const ACCOUNT: &str = "fixture-account";

fn discovery_reply_for_account(line: &str) -> serde_json::Value {
    let mut reply = discovery_reply(line);
    if let Some(login) = reply.pointer_mut("/data/viewer/login") {
        *login = json!(ACCOUNT);
    }
    reply
}

#[test]
fn configured_archive_limit_rejects_response_bytes_with_actionable_guidance() {
    let url = serve(Arc::new(move |request| {
        if request.line.contains("/zipball/") {
            return (200, "x".repeat(1_048_577));
        }
        (200, discovery_reply_for_account(&request.line).to_string())
    }));
    let bound = client(url, &token("dummy-test-only-token"))
        .bind_read(ACCOUNT)
        .unwrap()
        .with_package_download_limit_mib(1)
        .unwrap();
    let error = bound
        .download_repository("acme/board", &"a".repeat(40))
        .unwrap_err();
    assert!(matches!(
        error,
        subspace_core::http::Error::Status { status: 413, .. }
    ));
    let message = error.to_string();
    assert!(message.contains("1048577 bytes"));
    assert!(message.contains("1 MiB"));
    assert!(message.contains("github.packageDownloadLimitMiB"));
    assert!(message.contains("folder path"));
}

#[test]
fn configured_archive_limit_rejects_release_metadata_before_asset_request() {
    let downloads = Arc::new(AtomicUsize::new(0));
    let seen = downloads.clone();
    let url = serve(Arc::new(move |request| {
        if request.line.contains("/releases/assets/") {
            seen.fetch_add(1, Ordering::SeqCst);
        }
        let mut reply = discovery_reply_for_account(&request.line);
        if request.line.contains("/releases/7 ") {
            reply["assets"][0]["size"] = json!(2_097_152);
        }
        (200, reply.to_string())
    }));
    let bound = client(url, &token("dummy-test-only-token"))
        .bind_read(ACCOUNT)
        .unwrap()
        .with_package_download_limit_mib(1)
        .unwrap();
    let message = bound
        .download_release("acme/board", 7, "board.zip", false)
        .unwrap_err()
        .to_string();
    assert!(message.contains("2.00 MiB"));
    assert!(message.contains("1 MiB"));
    assert!(message.contains("github.packageDownloadLimitMiB"));
    assert!(!message.contains("folder path"));
    assert_eq!(downloads.load(Ordering::SeqCst), 0);
}

#[test]
fn invalid_archive_cap_cannot_be_installed_on_a_binding() {
    let url = serve(Arc::new(move |request| {
        (200, discovery_reply_for_account(&request.line).to_string())
    }));
    for cap in [0, 1025] {
        let message = client(url.clone(), &token("dummy-test-only-token"))
            .bind_read(ACCOUNT)
            .unwrap()
            .with_package_download_limit_mib(cap)
            .err()
            .unwrap()
            .to_string();
        assert!(message.contains("github.packageDownloadLimitMiB"));
    }
}

fn preflight_server(truncated: bool) -> String {
    let commit = "a".repeat(40);
    let root = "b".repeat(40);
    let folder = "c".repeat(40);
    let blob = "d".repeat(40);
    let commit_path = format!("GET /repos/acme/board/commits/{commit} ");
    let root_path = format!("GET /repos/acme/board/git/trees/{root} ");
    let folder_path = format!("GET /repos/acme/board/git/trees/{folder}?recursive=1 ");
    let commit_reply = json!({"sha": &commit, "commit": {"tree": {"sha": &root}}}).to_string();
    let root_reply = json!({
        "sha": &root,
        "truncated": false,
        "tree": [{"path": "board", "mode": "040000", "type": "tree", "sha": &folder}],
    })
    .to_string();
    let folder_reply = json!({
        "sha": &folder,
        "truncated": truncated,
        "tree": [{"path": "index.html", "mode": "100644", "type": "blob", "sha": &blob, "size": 3}],
    })
    .to_string();
    serve(Arc::new(move |request| {
        let line = &request.line;
        if line.starts_with("POST /graphql") {
            return (200, discovery_reply_for_account(line).to_string());
        }
        if line.starts_with(&commit_path) {
            return (200, commit_reply.clone());
        }
        if line.starts_with(&root_path) {
            return (200, root_reply.clone());
        }
        if line.starts_with(&folder_path) {
            return (200, folder_reply.clone());
        }
        panic!("unexpected preflight request: {line}");
    }))
}

#[test]
fn tree_metadata_preflight_reads_sizes_before_git() {
    let bound = client(preflight_server(false), &token("dummy-test-only-token"))
        .bind_read(ACCOUNT)
        .unwrap();
    bound
        .preflight_tree_metadata_for_test("acme/board", &"a".repeat(40), "board")
        .unwrap();
}

#[test]
fn tree_metadata_preflight_fails_closed_on_truncation() {
    let bound = client(preflight_server(true), &token("dummy-test-only-token"))
        .bind_read(ACCOUNT)
        .unwrap();
    let error = bound
        .preflight_tree_metadata_for_test("acme/board", &"a".repeat(40), "board")
        .unwrap_err();
    assert!(error.to_string().contains("truncated"), "{error}");
}

#[test]
fn git_folder_checkout_fails_closed_for_a_non_public_api_origin() {
    let url = serve(Arc::new(move |request| {
        (200, discovery_reply_for_account(&request.line).to_string())
    }));
    let bound = client(url, &token("dummy-test-only-token"))
        .bind_read(ACCOUNT)
        .unwrap();
    let error = bound
        .checkout_repository_folder(
            "acme/board",
            &"a".repeat(40),
            "board",
            std::path::Path::new("unused-test-destination"),
        )
        .unwrap_err();
    assert!(error.to_string().contains("public GitHub API"));
}

#[test]
fn git_folder_operation_rechecks_authorization_before_rejecting_invalid_sha() {
    let memberships = Arc::new(AtomicUsize::new(0));
    let seen = memberships.clone();
    let url = serve(Arc::new(move |request| {
        assert_eq!(request.authorization, "Bearer dummy-test-only-bound-token");
        if request.line.contains("/memberships/orgs/acme ") {
            seen.fetch_add(1, Ordering::SeqCst);
        }
        (200, discovery_reply_for_account(&request.line).to_string())
    }));
    let credential = token("dummy-test-only-bound-token");
    let bound = client(url, &credential).bind_read(ACCOUNT).unwrap();
    *credential.lock().unwrap() = "dummy-test-only-switched-token".into();
    for read in [&bound, &bound.clone()] {
        let error = read
            .checkout_repository_folder(
                "acme/board",
                "invalid-sha",
                "board",
                std::path::Path::new("unused-test-destination"),
            )
            .unwrap_err();
        assert!(error.to_string().contains("40-character"));
        assert!(!error.to_string().contains("dummy-test-only"));
    }
    assert_eq!(memberships.load(Ordering::SeqCst), 2);
}
