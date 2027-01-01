use crate::tests::offline::{fixture_hub, offline_with, wait_for};
use serde_json::{Value, json};
use subspace_framework::contracts::issues::IssueSummary;
use subspace_issues_core::test_support::row;

/// The issue as its own endpoint gives it.
fn detail(checks: &Value) -> Value {
    let mut detail = row("1", "Fixture tile");
    detail["type"] = json!("tracker");
    detail["todos"] = json!([]);
    detail["assignee"] = json!({"userId":"agent", "displayName":"andromeda", "kind":"agent", "isFormerMember":false, "agent":{"rank":"captain", "fleet":"fixture-fleet", "ship":"fixture-ship"}});
    detail["owner"] = json!({"userId":"owner", "displayName":"Rosa Fixture", "kind":"human", "isFormerMember":false, "agent":null});
    detail["progress"] =
        json!({"done":3,"total":7,"canceled":0,"duplicate":0,"sample":[],"hasMore":false});
    detail["pullRequestSummary"] =
        json!({"total":5,"open":1,"closed":0,"merged":4,"closingPending":0,"checksState":checks});
    detail["dueDate"] = json!("2026-11-20");
    detail["readyForAgents"] = json!(true);
    detail["lastActivity"] = json!({"kind":"comment.created", "occurredAt":"2026-11-16T12:00:00Z", "actor":{"type":"agent","userId":"agent","person":detail["assignee"],"label":null}});
    detail
}

/// Its card, in the shape that the API gives one.
fn card(detail: &Value) -> Value {
    let agent = json!({"userId":"agent","displayName":"andromeda","isFormerMember":false,"kind":"agent","agent":{"rank":"captain"}});
    json!({
        "identifier": "SUB-1", "type": "tracker", "title": "Fixture tile",
        "summary": detail["summary"], "archivedAt": null, "parent": null,
        "state": {"type": detail["state"]["type"], "name": detail["state"]["name"]},
        "lastActivityAt": "2026-11-16T12:00:00Z", "progress": {"total": 7, "done": 3},
        "assignee": agent, "owner": detail["owner"], "priority": 2, "dueDate": "2026-11-20",
        "readyForAgents": true, "pullRequestSummary": {"total": 5, "open": 1, "closed": 0,
            "merged": 4, "closingPending": 0, "lastObservedAt": "2026-11-16T12:00:00Z"},
        "lastActivity": {"kind": "comment.created", "occurredAt": "2026-11-16T12:00:00Z",
            "actor": {"type": "agent", "person": agent, "label": null}},
    })
}

/// What Channels is told of the issue by a server with `features`, which
/// knows the state of the `checks` if it can.
fn resolved(features: &'static [&'static str], checks: Value) -> IssueSummary {
    let fixture = offline_with(move |request| {
        let detail = detail(&checks);
        let reply = match request.path.as_str() {
            "/api/v1/me" => json!({"userId": "me", "kind": "human", "displayName": "Ada",
                "features": features}),
            "/api/v1/resolve" => json!({"items": [{"reference": "SUB-1", "kind": "issue",
                "status": "available", "issue": card(&detail)}]}),
            "/api/v1/issues/SUB-1" if features.is_empty() => detail,
            "/api/v1/issues/SUB-1" => return Some((500, String::new())),
            _ => return None,
        };
        Some((200, reply.to_string()))
    });
    let (hub, _) = fixture_hub(&fixture);
    wait_for(|| !hub.irc_snapshot().project_keys().is_empty());
    hub.resolve_references(&["SUB-1"], "subspace-api");
    wait_for(|| !hub.irc_snapshot().cards().is_empty());
    let snapshot = hub.irc_snapshot();
    let summary = super::from_card(&snapshot, snapshot.cards()[0].card().unwrap());
    hub.stop();
    summary
}
#[test]
fn api_card_preserves_optional_tile_facts_through_the_responder() {
    let issue = resolved(&[], json!("success"));
    assert!(issue.tracker);
    assert_eq!(issue.priority(), Some(2));
    assert_eq!(issue.assignee.as_deref(), Some("andromeda"));
    assert_eq!(issue.assignee_id(), Some("agent"));
    assert_eq!(issue.assignee_kind(), Some("agent"));
    assert_eq!(issue.assignee_rank(), Some("captain"));
    let owner = issue.owner().unwrap();
    assert_eq!(
        (owner.id.as_str(), owner.name.as_str(), owner.kind.as_str()),
        ("owner", "Rosa Fixture", "human")
    );
    let progress = issue.progress().unwrap();
    assert_eq!((progress.done, progress.total), (3, 7));
    let prs = issue.pull_requests().unwrap();
    assert_eq!((prs.total, prs.open, prs.closed, prs.merged), (5, 1, 0, 4));
    assert_eq!(prs.checks.as_deref(), Some("success"));
    assert_eq!(issue.due_date(), Some("2026-11-20"));
    assert_eq!(issue.ready_for_agents(), Some(true));
    let activity = issue.latest_activity().unwrap();
    assert_eq!(
        (
            activity.kind.as_str(),
            activity.occurred_at.as_str(),
            activity.actor.as_deref()
        ),
        ("comment.created", "2026-11-16T12:00:00Z", Some("andromeda"))
    );
}
#[test]
fn a_card_says_all_that_the_issue_itself_says_on_a_tile() {
    let card = resolved(&["referenceCards"], Value::Null);
    assert_eq!(card.assignee_rank(), Some("captain"));
    // Neither may be printed, as both are content of an issue.
    assert!(same_but_address(card, resolved(&[], Value::Null)));
}

/// Each fixture serves from an address of its own.
fn same_but_address(mut one: IssueSummary, mut other: IssueSummary) -> bool {
    one.url.clear();
    other.url.clear();
    one == other
}

#[test]
fn invalid_service_counts_are_bounded() {
    assert_eq!(super::count(-1), 0);
    assert_eq!(super::count(7), 7);
}
