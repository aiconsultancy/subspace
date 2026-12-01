use serde_json::{Value, json};
use subspace_client_test_support::Mock;

use super::{client, token};

#[test]
fn open_pull_requests_page_deduplicate_and_keep_repository_spelling() {
    let mock = Mock::new(|request| {
        let body: Value = serde_json::from_str(&request.body).unwrap();
        assert_eq!(
            body["variables"]["query"],
            "is:pr is:open repo:example-org/example-app sort:updated-desc"
        );
        let second = body["variables"]["after"] == "next";
        let pr = |number| json!({"number":number,"url":format!("https://github.com/Example-Org/Example-App/pull/{number}"),"isDraft":true,"repository":{"nameWithOwner":"Example-Org/Example-App"}});
        let nodes = if second {
            json!([pr(1), pr(2)])
        } else {
            json!([pr(1), null])
        };
        (200, json!({"data":{"search":{"issueCount":2,"nodes":nodes,"pageInfo":{"hasNextPage":!second,"endCursor":if second { Value::Null } else { json!("next") }}}}}).to_string())
    });
    let open = client(mock.base_url().into(), &token("fixture"))
        .open_pull_requests("example-user", &["example-org/example-app".into()])
        .unwrap();
    assert_eq!(open.repo("EXAMPLE-ORG/EXAMPLE-APP").len(), 2);
    assert_eq!(
        open.repo("example-org/example-app")[0].repo,
        "Example-Org/Example-App"
    );
    assert!(open.repo("example-org/example-app")[0].draft);
    assert!(!open.truncated);
    assert_eq!(mock.requests().len(), 2);
}

#[test]
fn account_wide_open_pr_searches_each_stop_at_the_page_cap() {
    let mock = Mock::new(|request| {
        let body: Value = serde_json::from_str(&request.body).unwrap();
        let query = body["variables"]["query"].as_str().unwrap();
        assert!(query.starts_with("is:pr is:open"));
        assert!(!query.contains("repo:"));
        (
            200,
            json!({"data":{"search":{
                "issueCount":0,"nodes":[],"pageInfo":{"hasNextPage":true,"endCursor":"more"}
            }}})
            .to_string(),
        )
    });
    let client = client(mock.base_url().into(), &token("fixture"));
    let open = client.open_pull_requests("example-user", &[]).unwrap();
    assert!(open.truncated);
    assert_eq!(mock.requests().len(), 30);
    assert!(
        client
            .open_pull_requests("example-user", &["bad/repo repo:other/repo".into()])
            .is_err()
    );
    assert_eq!(mock.requests().len(), 30);
}

#[test]
fn open_pull_requests_report_matches_github_did_not_return() {
    let mock = Mock::new(|_| {
        let pr = json!({"number":1,"url":"https://github.com/example-org/example-app/pull/1","isDraft":false,"repository":{"nameWithOwner":"example-org/example-app"}});
        (
            200,
            json!({"data":{"search":{
                "issueCount":1001,"nodes":[pr],"pageInfo":{"hasNextPage":false,"endCursor":null}
            }}})
            .to_string(),
        )
    });
    let open = client(mock.base_url().into(), &token("fixture"))
        .open_pull_requests("example-user", &["example-org/example-app".into()])
        .unwrap();
    assert_eq!(open.repo("example-org/example-app").len(), 1);
    assert!(open.truncated);
    assert_eq!(mock.requests().len(), 1);
}
