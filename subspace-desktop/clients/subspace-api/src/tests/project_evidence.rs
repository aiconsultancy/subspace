use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::{client, issue_evidence::entry};
use crate::{
    Client, Error,
    project_evidence::{
        ProjectEvidenceAuthor, ProjectEvidenceGroupBy, ProjectEvidenceQuery, ProjectEvidenceRead,
        ProjectEvidenceState,
    },
};

#[test]
fn filters_cursor_and_screenshot_bytes_use_the_project_and_entry_routes() {
    let mock = Mock::with_headers(|request| {
        if request.path.starts_with("/api/v1/projects/SUB/evidence?") {
            (
                200,
                Vec::new(),
                evidence_page("delivery", "issue").to_string(),
            )
        } else {
            (
                200,
                vec![
                    ("Content-Type".into(), "image/png".into()),
                    ("X-Content-Type-Options".into(), "nosniff".into()),
                ],
                "data".into(),
            )
        }
    });
    let mut query = ProjectEvidenceQuery {
        group_by: ProjectEvidenceGroupBy::Milestone,
        state: ProjectEvidenceState::Completed,
        added_by: ProjectEvidenceAuthor::Agents,
        search: Some("cold cache".into()),
        ..Default::default()
    };
    query.page.cursor = Some("previous".into());
    let api = client(&mock);
    let ProjectEvidenceRead::Page(result) = api.project_evidence("SUB", &query).unwrap() else {
        panic!("expected a page of evidence");
    };
    assert_eq!(result.summary.entries, 10);
    assert_eq!(result.groups[0].issues_total, 8);
    assert_eq!(result.next_cursor.as_deref(), Some("next"));
    let image = result.items[0].evidence[0].screenshots().next().unwrap();
    assert_eq!(api.fetch_image(&image, 4).unwrap(), b"data");
    let requests = mock.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(
        requests[0].path,
        "/api/v1/projects/SUB/evidence?limit=50&cursor=previous&groupBy=milestone&state=completed&addedBy=agents&q=cold+cache"
    );
    assert_eq!(
        requests[1].path,
        "/api/v1/issues/issue/evidence/entry/images/screenshot"
    );
    assert!(!image.can_remove_attachment());
}

fn evidence_page(group_key: &str, owner: &str) -> Value {
    json!({
        "summary":{"issuesWithEvidence":7,"entries":10,"completedWithoutEvidence":2},
        "groups":[{"key":"delivery","tracker":null,"milestone":{"id":"delivery","name":"First delivery"},
            "issuesWithEvidence":7,"issuesTotal":8}],
        "items":[{"id":"issue","identifier":"SUB-2","title":"Delivery check","type":"issue",
            "state":{"id":"complete","name":"Done","type":"completed"},"parent":null,"milestone":null,
            "groupKey":group_key,"evidenceCount":1,"latestEvidenceAt":"2026-11-28T12:00:00Z",
            "evidence":[entry("entry", owner)]}],
        "nextCursor":"next"
    })
}

#[test]
fn rows_must_reference_a_group_in_the_page_and_own_their_entries() {
    for (group, owner) in [("missing", "issue"), ("delivery", "another-issue")] {
        let mock = Mock::new(move |_| (200, evidence_page(group, owner).to_string()));
        assert!(matches!(
            client(&mock).project_evidence("SUB", &ProjectEvidenceQuery::default()),
            Err(Error::InvalidResponse)
        ));
    }
}

#[test]
fn only_the_stale_cursor_problem_on_a_continuation_is_typed() {
    let stale = "urn:subspace:problem:stale-cursor";
    for (cursor, kind, stale_continuation) in [
        (Some("previous"), stale, true),
        (Some("previous"), "about:blank", false),
        (None, stale, false),
    ] {
        let mock = Mock::with_headers(move |_| {
            (
                409,
                vec![("Content-Type".into(), "application/problem+json".into())],
                json!({"type":kind, "status":409}).to_string(),
            )
        });
        let mut query = ProjectEvidenceQuery::default();
        query.page.cursor = cursor.map(str::to_owned);
        let result = client(&mock).project_evidence("SUB", &query);
        if stale_continuation {
            assert!(matches!(result, Ok(ProjectEvidenceRead::StaleCursor)));
        } else {
            assert!(matches!(result, Err(Error::UnexpectedStatus(409))));
        }
    }
}

#[test]
fn older_endpoints_and_nett_are_hidden_but_a_service_error_is_reported() {
    let query = ProjectEvidenceQuery::default();
    for status in [404, 405, 501] {
        let mock = Mock::new(move |_| (status, String::new()));
        assert!(matches!(
            client(&mock).project_evidence("SUB", &query),
            Ok(ProjectEvidenceRead::Unsupported)
        ));
    }
    let mock = Mock::new(|_| (503, String::new()));
    let failing = client(&mock);
    assert!(matches!(
        failing.project_evidence("SUB", &query),
        Err(Error::UnexpectedStatus(503))
    ));
    assert_eq!(failing.features.failures(), 1, "the next stream reads it");
    let nett = Client::nett_loopback(&format!("{}/api", mock.base_url()), None, None).unwrap();
    assert!(matches!(
        nett.project_evidence("SUB", &query),
        Ok(ProjectEvidenceRead::Unsupported)
    ));
    assert_eq!(mock.requests().len(), 1);
}

#[test]
fn a_problem_404_reports_a_missing_project() {
    let mock = Mock::with_headers(|_| {
        (
            404,
            vec![(
                "Content-Type".into(),
                "application/problem+json; charset=utf-8".into(),
            )],
            json!({"status":404, "title":"Not Found", "detail":"Project not found."}).to_string(),
        )
    });
    assert!(matches!(
        client(&mock).project_evidence("SUB", &ProjectEvidenceQuery::default()),
        Err(Error::NotFound)
    ));
}
