use crate::{Client, Error, issue_evidence::IssueEvidence, uploads::UploadError};
use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::{client, page, person};

fn entry(id: &str, issue: &str) -> Value {
    json!({
        "id":id, "issueId":issue, "title":"Fixture evidence", "note":null,
        "media":[{"id":"screenshot","fileName":"Fixture.png","contentType":"image/png",
                  "sizeBytes":4,"sha256":"fixture","url":"https://example.com/ignored"}],
        "pullRequestUrl":null,"commitSha":null, "createdBy":person("me"), "updatedBy":null,
        "relayedCrew":{"name":"Fixture crew","model":"Fixture model"}, "source":"mcp",
        "createdAt":"2026-11-28T12:00:00Z","updatedAt":"2026-11-28T12:00:00Z",
        "version":2,"canEdit":true
    })
}

fn nett_client(mock: &Mock) -> Client {
    Client::nett_loopback(&format!("{}/api", mock.base_url()), None, None).unwrap()
}

#[test]
fn list_reads_all_pages_and_fences_the_issue_identity() {
    const ISSUE: &str = "00000000-0000-4000-8000-000000000001";
    const OTHER_ISSUE: &str = "00000000-0000-4000-8000-000000000002";
    let mock = Mock::new(|r| match r.path.as_str() {
        "/api/v1/issues/SUB-1/evidence?limit=50" => {
            (200, page(vec![entry("first", ISSUE)], Some("second")))
        }
        "/api/v1/issues/SUB-1/evidence?limit=50&cursor=second" => {
            (200, page(vec![entry("second", ISSUE)], Some("")))
        }
        _ => (200, page(vec![entry("first", ISSUE)], None)),
    });
    let api = client(&mock);
    let entries = api.issue_evidence("SUB-1").unwrap().unwrap();
    assert_eq!(
        entries
            .iter()
            .map(|entry| entry.id.as_str())
            .collect::<Vec<_>>(),
        ["first", "second"]
    );
    assert_eq!(entries[0].version, 2);
    assert!(entries[0].can_edit);
    assert_eq!(
        entries[0].relayed_crew.as_ref().unwrap().name,
        "Fixture crew"
    );
    assert!(api.issue_evidence(ISSUE).unwrap().is_some());
    assert!(matches!(
        api.issue_evidence(OTHER_ISSUE),
        Err(Error::InvalidResponse)
    ));
}

#[test]
fn absent_statuses_and_the_other_backend_hide_evidence() {
    for status in [405, 501] {
        let mock = Mock::new(move |_| (status, "{}".into()));
        assert!(client(&mock).issue_evidence("1").unwrap().is_none());
    }
    let mock = Mock::new(|_| (503, "{}".into()));
    assert!(client(&mock).issue_evidence("1").is_err());
    let nett = nett_client(&mock);
    assert!(nett.issue_evidence("1").unwrap().is_none());
    assert_eq!(mock.requests().len(), 1);
}

#[test]
fn list_distinguishes_an_unreadable_issue_from_an_absent_route() {
    let mock = Mock::with_headers(|request| {
        if request.path.contains("/issues/1/") {
            (
                404,
                vec![("Content-Type".into(), "application/problem+json".into())],
                json!({"type":"about:blank","status":404,"title":"Not Found","detail":"Issue not found."}).to_string(),
            )
        } else {
            (404, Vec::new(), String::new())
        }
    });
    let api = client(&mock);
    assert!(matches!(api.issue_evidence("1"), Err(Error::NotFound)));
    assert!(matches!(
        api.issue_evidence("2"),
        Err(Error::UnexpectedStatus(404))
    ));
}

#[test]
fn evidence_bytes_use_only_the_entry_route_and_keep_the_shared_limits() {
    let mock = Mock::with_headers(|_| {
        (
            200,
            vec![
                ("Content-Type".into(), "image/png".into()),
                ("X-Content-Type-Options".into(), "nosniff".into()),
            ],
            "data".into(),
        )
    });
    let api = client(&mock);
    let entry: IssueEvidence = serde_json::from_value(entry("entry", "1")).unwrap();
    let screenshot = entry.screenshots().next().unwrap();
    assert_eq!(screenshot.evidence_entry(), Some("entry"));
    assert_eq!(api.fetch_image(&screenshot, 4).unwrap(), b"data");
    assert_eq!(api.fetch_image(&screenshot, 3), Err(Error::InvalidResponse));
    assert!(!screenshot.can_save_attachment());
    assert!(!screenshot.can_remove_attachment());
    assert_eq!(api.fetch_file(&screenshot, 4), Err(Error::InvalidRequest));
    assert!(
        mock.requests()
            .iter()
            .all(|r| r.path == "/api/v1/issues/1/evidence/entry/images/screenshot")
    );
    assert_eq!(mock.requests().len(), 2);
}

#[test]
fn evidence_screenshots_cannot_use_attachment_transport() {
    let mock = Mock::new(|_| (200, "true".into()));
    let api = client(&mock);
    let nett = nett_client(&mock);
    let entry: IssueEvidence = serde_json::from_value(entry("entry", "1")).unwrap();
    let mut screenshot = entry.screenshots().next().unwrap();
    screenshot.content_type = "text/plain".into();
    for api in [&api, &nett] {
        assert_eq!(api.fetch_text(&screenshot, 4), Err(Error::InvalidRequest));
        assert_eq!(
            api.delete_media(&screenshot),
            Err(UploadError::UnsupportedFile)
        );
        assert_eq!(
            api.remove_issue_attachment(&screenshot),
            Err(UploadError::UnsupportedFile)
        );
        assert_eq!(
            api.restore_attachment("1", &screenshot),
            Err(UploadError::UnsupportedFile)
        );
    }
    assert!(mock.requests().is_empty());
}

#[test]
fn nett_refuses_evidence_png_bytes_without_a_request() {
    let mock = Mock::new(|_| (200, "data".into()));
    let nett = nett_client(&mock);
    let entry: IssueEvidence = serde_json::from_value(entry("entry", "1")).unwrap();
    let screenshot = entry.screenshots().next().unwrap();
    assert_eq!(nett.fetch_image(&screenshot, 4), Err(Error::NotFound));
    assert_eq!(nett.fetch_file(&screenshot, 4), Err(Error::InvalidRequest));
    assert!(mock.requests().is_empty());
}
