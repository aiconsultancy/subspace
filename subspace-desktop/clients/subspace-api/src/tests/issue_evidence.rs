mod writes;

use crate::{
    Client, Error,
    issue_evidence::{EvidenceWriteError, IssueEvidence, IssueEvidenceFields, IssueEvidenceRead},
    uploads::UploadError,
};
use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::{client, page, person};

const ISSUE: &str = "00000000-0000-4000-8000-000000000001";

pub(super) fn entry(id: &str, issue: &str) -> Value {
    json!({
        "id":id, "issueId":issue, "title":"Fixture evidence", "note":null,
        "media":[{"id":"screenshot","fileName":"Fixture.png","contentType":"image/png",
                  "sizeBytes":4,"sha256":"fixture","url":"https://example.com/ignored"}],
        "mediaRevision":1,"pullRequestUrl":null,"commitSha":null, "createdBy":person("me"), "updatedBy":null,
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
    let IssueEvidenceRead::Entries(entries) = api.issue_evidence("SUB-1", || true).unwrap() else {
        panic!("expected evidence entries")
    };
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
    assert!(matches!(
        api.issue_evidence(ISSUE, || true),
        Ok(IssueEvidenceRead::Entries(_))
    ));
    assert!(matches!(
        api.issue_evidence(OTHER_ISSUE, || true),
        Err(Error::InvalidResponse)
    ));
}

/// Whether the evidence cannot be read and the next stream makes up for it.
fn fails_and_counts(client: &Client) -> bool {
    client.issue_evidence("1", || true).is_err() && client.features.failures() == 1
}

#[test]
fn absent_statuses_and_the_other_backend_hide_evidence() {
    for status in [405, 501] {
        let mock = Mock::new(move |_| (status, "{}".into()));
        assert!(matches!(
            client(&mock).issue_evidence("1", || true),
            Ok(IssueEvidenceRead::Unsupported)
        ));
    }
    let mock = Mock::new(|_| (200, "{\"items\":".into()));
    assert!(fails_and_counts(&client(&mock)));
    let mock = Mock::new(|_| (503, "{}".into()));
    assert!(fails_and_counts(&client(&mock)));
    let nett = nett_client(&mock);
    assert!(matches!(
        nett.issue_evidence("1", || true),
        Ok(IssueEvidenceRead::Unsupported)
    ));
    assert_eq!(mock.requests().len(), 1);
}

#[test]
fn list_distinguishes_an_unreadable_issue_from_an_absent_route() {
    let mock = Mock::with_headers(|request| {
        if request.path.contains("/issues/1/") {
            (
                404,
                vec![("Content-Type".into(), "application/problem+json".into())],
                json!({"type":"urn:subspace:problem:issue-not-found","status":404,"title":"Not Found","detail":"Different wording."}).to_string(),
            )
        } else {
            (404, Vec::new(), String::new())
        }
    });
    let api = client(&mock);
    assert!(matches!(
        api.issue_evidence("1", || true),
        Ok(IssueEvidenceRead::Missing)
    ));
    assert!(matches!(
        api.issue_evidence("2", || true),
        Ok(IssueEvidenceRead::UnmarkedNotFound)
    ));
    assert_eq!(mock.requests().len(), 2);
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
fn missing_evidence_bytes_return_the_shared_not_found_error() {
    let mock = Mock::with_headers(|_| {
        (
            404,
            vec![("Content-Type".into(), "application/problem+json".into())],
            json!({"type":"urn:subspace:problem:evidence-image-not-found"}).to_string(),
        )
    });
    let entry: IssueEvidence = serde_json::from_value(entry("entry", "1")).unwrap();
    let screenshot = entry.screenshots().next().unwrap();
    assert_eq!(
        client(&mock).fetch_image(&screenshot, 4),
        Err(Error::NotFound)
    );
    assert_eq!(mock.requests().len(), 1);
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
    assert_eq!(nett.fetch_image(&screenshot, 4), Err(Error::Unsupported));
    assert_eq!(nett.fetch_file(&screenshot, 4), Err(Error::InvalidRequest));
    assert!(mock.requests().is_empty());
}

#[test]
fn nett_refuses_evidence_writes_without_an_http_status() {
    let mock = Mock::new(|_| (200, "true".into()));
    let nett = nett_client(&mock);
    let fields = IssueEvidenceFields::new("Playback", "Passed.", "", "").unwrap();
    assert!(matches!(
        nett.add_issue_evidence(ISSUE, &fields, uuid::Uuid::new_v4()),
        Err(EvidenceWriteError::Transport(Error::Unsupported))
    ));
    assert!(matches!(
        nett.remove_issue_evidence_image(ISSUE, "entry", "image"),
        Err(EvidenceWriteError::Transport(Error::Unsupported))
    ));
    assert!(mock.requests().is_empty());
}

#[test]
fn retiring_evidence_during_a_page_prevents_the_next_request() {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    let active = Arc::new(AtomicBool::new(true));
    let current = active.clone();
    let mock = Mock::new(move |_| {
        current.store(false, Ordering::Release);
        (200, page(vec![entry("first", "1")], Some("second")))
    });
    assert!(matches!(
        client(&mock).issue_evidence("1", || active.load(Ordering::Acquire)),
        Ok(IssueEvidenceRead::Retired)
    ));
    assert_eq!(mock.requests().len(), 1);
}

#[test]
fn evidence_fields_match_the_api_validation() {
    let valid = |url, sha| IssueEvidenceFields::new("Playback", "Passed.", url, sha).is_ok();
    assert!(valid("https://example.test/pull/42", "1aB34cD"));
    assert!(valid("HtTpS://example.test/pull/42", "1aB34cD"));
    assert!(valid("", ""));
    for url in [
        "http://example.test",
        "https:example.test",
        "https://",
        "https://a@example.test",
        "https://example.test/a b",
    ] {
        assert!(!valid(url, "a1b2c3d"), "{url}");
    }
    for sha in ["abcdef", "abcdefg", &"a".repeat(65)] {
        assert!(!valid("", sha), "{sha}");
    }
    assert!(IssueEvidenceFields::new(&"x".repeat(201), "", "", "").is_err());
    assert!(IssueEvidenceFields::new("Playback", &"x".repeat(10001), "", "").is_err());
}
