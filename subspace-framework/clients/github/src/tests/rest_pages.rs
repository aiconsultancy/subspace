use serde_json::json;
use subspace_client_test_support::Mock;

use super::{client, token};

#[test]
fn organisation_repositories_use_membership_and_keep_later_pages() {
    let mock = Mock::with_headers(|request| {
        if request.path.ends_with("page=2") {
            return (
                200,
                vec![],
                json!([{"full_name":"another-org/docs"}]).to_string(),
            );
        }
        assert_eq!(
            request.path,
            "/user/repos?affiliation=organization_member&sort=pushed&per_page=100"
        );
        (
            200,
            vec![(
                "Link".into(),
                "<?affiliation=organization_member&per_page=100&page=2>; rel=\"next\"".into(),
            )],
            json!([{"full_name":"example-org/tools","private":true}]).to_string(),
        )
    });
    let repositories = client(mock.base_url().into(), &token("fixture"))
        .organisation_repositories("example-user")
        .unwrap();
    assert_eq!(repositories.len(), 2);
    assert_eq!(repositories[0].full_name, "example-org/tools");
    assert!(repositories[0].private);
    assert_eq!(repositories[1].full_name, "another-org/docs");
    assert_eq!(mock.requests().len(), 2);
}

#[test]
fn rest_pages_follow_same_origin_links_and_report_truncation() {
    let mock = Mock::with_headers(|request| {
        let host = request
            .headers
            .iter()
            .find(|(name, _)| name == "host")
            .unwrap()
            .1
            .clone();
        if request.path.ends_with("page=2") {
            return (200, vec![], json!({"items":[{"number":2}]}).to_string());
        }
        (
            200,
            vec![(
                "Link".into(),
                format!(
                    "<http://{host}/repos/example-org/example-app/issues?page=2>; rel=\"next\""
                ),
            )],
            json!([{"number":1}]).to_string(),
        )
    });
    let client = client(mock.base_url().into(), &token("fixture"));
    let first = client
        .rest_pages(
            "example-user",
            "/repos/example-org/example-app/issues?per_page=100",
            1,
        )
        .unwrap();
    assert_eq!(first.items, [json!({"number":1})]);
    assert!(first.truncated);
    let all = client
        .rest_pages(
            "example-user",
            "/repos/example-org/example-app/issues?per_page=100",
            2,
        )
        .unwrap();
    assert_eq!(all.items, [json!({"number":1}), json!({"number":2})]);
    assert!(!all.truncated);
    assert!(mock.requests().iter().all(|request| {
        request
            .headers
            .iter()
            .any(|(key, value)| key == "authorization" && value == "Bearer fixture")
    }));
}

#[test]
fn rest_pages_reject_external_links_and_invalid_inputs() {
    let mock = Mock::with_headers(|_| {
        (
            200,
            vec![(
                "Link".into(),
                "<https://external.example.com/tasks>; rel=\"next\"".into(),
            )],
            "[]".into(),
        )
    });
    let client = client(mock.base_url().into(), &token("fixture"));
    assert!(
        client
            .rest_pages("example-user", "/repos/example-org/example-app/issues", 2)
            .is_err()
    );
    assert_eq!(mock.requests().len(), 1);
    for path in [
        "https://external.example.com/tasks",
        "//external.example.com/tasks",
        "/../tasks",
        "/tasks#fragment",
    ] {
        assert!(
            client.rest_pages("example-user", path, 1).is_err(),
            "{path}"
        );
    }
    assert!(client.rest_pages("example-user", "/tasks", 0).is_err());
    assert!(client.rest_pages("example-user", "/tasks", 11).is_err());
    assert!(client.rest_pages("bad login", "/tasks", 1).is_err());
    assert_eq!(mock.requests().len(), 1);
}

#[test]
fn enterprise_api_pages_cannot_escape_the_api_prefix() {
    let mock = Mock::with_headers(|request| {
        let host = request
            .headers
            .iter()
            .find(|(name, _)| name == "host")
            .unwrap()
            .1
            .clone();
        (
            200,
            vec![(
                "Link".into(),
                format!("<http://{host}/outside?page=2>; rel=\"next\""),
            )],
            "[]".into(),
        )
    });
    let client = client(format!("{}/api/v3", mock.base_url()), &token("fixture"));
    assert!(
        client
            .rest_pages("example-user", "/repos/example-org/example-app/issues", 2)
            .is_err()
    );
    assert_eq!(mock.requests().len(), 1);
    assert_eq!(
        mock.requests()[0].path,
        "/api/v3/repos/example-org/example-app/issues"
    );
}

#[test]
fn rest_search_pages_keep_github_incomplete_results_signal() {
    let incomplete = Mock::new(|_| {
        (
            200,
            json!({"total_count":2,"incomplete_results":true,"items":[{"number":1}]}).to_string(),
        )
    });
    let page = client(incomplete.base_url().into(), &token("fixture"))
        .rest_pages("example-user", "/search/issues?q=example", 1)
        .unwrap();
    assert_eq!(page.items, [json!({"number":1})]);
    assert!(page.truncated);

    let complete = Mock::new(|_| {
        (
            200,
            json!({"total_count":1,"incomplete_results":false,"items":[{"number":1}]}).to_string(),
        )
    });
    let page = client(complete.base_url().into(), &token("fixture"))
        .rest_pages("example-user", "/search/issues?q=example", 1)
        .unwrap();
    assert!(!page.truncated);
}
