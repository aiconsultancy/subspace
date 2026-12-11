//! Changing a decision's answer, its comments and who a comment can
//! mention: what is sent, what is decoded and how refusals read. Fictional
//! values only.
use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::decisions::detail;
use super::{client, page};
use crate::decision_comments::DecisionCommentError;
use crate::decision_writes::{AnswerChange, AnswerChangeError, AnswerTarget, DecisionWriteError};
use crate::model::{DecisionDetail, DecisionOptionNotes, DecisionStatus};

const DECISION: &str = "00000000-0000-0000-0000-000000000001";
const ALEX: &str = "00000000-0000-0000-0000-00000000000a";

fn problem() -> Vec<(String, String)> {
    vec![("Content-Type".into(), "application/problem+json".into())]
}

fn comment(id: &str, parent: Option<&str>, version: i64) -> Value {
    json!({
        "id": id, "decisionId": DECISION, "parentCommentId": parent,
        "body": "See @[Alex](member:00000000-0000-0000-0000-00000000000a).",
        "version": version,
        "authorUserId": ALEX,
        "author": {"userId": ALEX, "displayName": "Alex", "available": true, "kind": "human"},
        "createdAt": "2026-12-01T09:00:00Z", "editedAt": null, "deletedAt": null,
        "replyCount": 2,
        "mentions": [{"userId": ALEX, "status": "active", "displayName": "Alex Morgan"}]
    })
}

#[test]
fn answer_changes_and_the_permission_decode_newest_first() {
    let mut value = detail();
    value["canChangeAnswer"] = json!(true);
    value["answerChanges"] = json!([{
        "id": "change-2",
        "from": {"status": "accepted", "selectedOptionId": "option-1", "optionLabel": "Relay first", "answerNotes": null},
        "to": {"status": "proposed", "selectedOptionId": null, "optionLabel": null, "answerNotes": null},
        "reason": "The relay test failed.",
        "changedBy": {"userId": ALEX, "displayName": "Alex", "available": true, "kind": "human"},
        "changedAt": "2026-12-02T10:00:00Z"
    }]);
    let detail: DecisionDetail = serde_json::from_value(value).unwrap();
    assert_eq!(detail.can_change_answer, Some(true));
    let change = &detail.answer_changes[0];
    assert_eq!(change.from.status, DecisionStatus::Accepted);
    assert_eq!(change.from.option_label.as_deref(), Some("Relay first"));
    assert_eq!(change.to.status, DecisionStatus::Proposed);
    assert_eq!(change.changed_by.display_name, "Alex");
    let older: DecisionDetail = serde_json::from_value(super::decisions::detail()).unwrap();
    assert_eq!(older.can_change_answer, None, "an older API leaves it out");
    assert!(older.answer_changes.is_empty());
}

#[test]
fn an_answer_change_sends_the_shown_version_and_reason_once() {
    let mock = Mock::new(|_| (200, detail().to_string()));
    let api = client(&mock);
    let accept = AnswerChange::new(
        AnswerTarget::Accept(Some("option-2".into())),
        "  Cheaper to run. ",
        Some(DecisionOptionNotes::Optional),
        "  Costs changed. ",
    )
    .unwrap();
    api.change_decision_answer(DECISION, 7, &accept).unwrap();
    let reopen =
        AnswerChange::new(AnswerTarget::Reopen, "dropped", None, "Needs another look").unwrap();
    api.change_decision_answer(DECISION, 8, &reopen).unwrap();
    let requests = mock.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].method, "PUT");
    assert_eq!(
        requests[0].path,
        format!("/api/v1/decisions/{DECISION}/answer")
    );
    let body: Value = serde_json::from_str(&requests[0].body).unwrap();
    assert_eq!(
        body,
        json!({"version": 7, "status": "accepted", "selectedOptionId": "option-2",
            "answerNotes": "Cheaper to run.", "reason": "Costs changed."})
    );
    let body: Value = serde_json::from_str(&requests[1].body).unwrap();
    assert_eq!(
        body,
        json!({"version": 8, "status": "proposed", "reason": "Needs another look"}),
        "a reopen clears the notes"
    );
}

#[test]
fn an_approval_changes_between_approved_and_changes_requested_without_a_rule_version() {
    let mock = Mock::new(|_| (200, detail().to_string()));
    let api = client(&mock);
    let request = AnswerChange::new(
        AnswerTarget::RequestChanges,
        "  Add the empty state. ",
        None,
        "The review missed it.",
    )
    .unwrap();
    api.change_decision_answer(DECISION, 4, &request).unwrap();
    let approve = AnswerChange::new(
        AnswerTarget::Accept(Some("approve-document".into())),
        "",
        None,
        "Fixed in revision 3.",
    )
    .unwrap();
    api.change_decision_answer(DECISION, 5, &approve).unwrap();
    let bodies: Vec<Value> = mock
        .requests()
        .iter()
        .map(|request| serde_json::from_str(&request.body).unwrap())
        .collect();
    assert_eq!(
        bodies[0],
        json!({"version": 4, "status": "rejected", "selectedOptionId": "request-changes",
            "revisionNotes": "Add the empty state.", "reason": "The review missed it."})
    );
    assert_eq!(
        bodies[1],
        json!({"version": 5, "status": "accepted", "selectedOptionId": "approve-document",
            "reason": "Fixed in revision 3."})
    );
    assert_eq!(
        AnswerChange::new(AnswerTarget::RequestChanges, "  ", None, "Because"),
        Err(AnswerChangeError::RevisionNotes),
        "a changes request says what needs to change"
    );
}

#[test]
fn an_answer_change_needs_a_reason_and_keeps_a_conflict_for_the_caller() {
    for reason in ["", "   ", &"x".repeat(1_001)] {
        assert_eq!(
            AnswerChange::new(AnswerTarget::Reject, "", None, reason),
            Err(AnswerChangeError::Reason)
        );
    }
    assert_eq!(
        AnswerChange::new(
            AnswerTarget::Accept(Some("option-1".into())),
            " ",
            Some(DecisionOptionNotes::Required),
            "Because"
        ),
        Err(AnswerChangeError::Notes)
    );
    let mock = Mock::new(|_| (409, json!({"detail": "fixture"}).to_string()));
    let change = AnswerChange::new(AnswerTarget::Reject, "", None, "Because").unwrap();
    assert_eq!(
        client(&mock)
            .change_decision_answer(DECISION, 3, &change)
            .err(),
        Some(DecisionWriteError::Conflict)
    );
    assert_eq!(mock.requests().len(), 1, "never replayed");
}

#[test]
fn comments_read_roots_and_replies_and_accept_either_author_field() {
    let mock = Mock::new(|request| {
        if request.path.contains("/replies") {
            let mut reply = comment("reply-1", Some("root-1"), 1);
            let author = reply.as_object_mut().unwrap().remove("author").unwrap();
            reply["actualAuthor"] = author;
            (200, page(vec![reply], None))
        } else {
            (200, page(vec![comment("root-1", None, 3)], Some("next")))
        }
    });
    let api = client(&mock);
    let roots = api.decision_comments(DECISION, None).unwrap();
    assert_eq!(roots.next_cursor.as_deref(), Some("next"));
    let root = &roots.items[0];
    assert_eq!(root.author.display_name, "Alex");
    assert_eq!(root.reply_count, 2);
    assert_eq!(
        root.mentions[0].display_name.as_deref(),
        Some("Alex Morgan")
    );
    assert!(!root.deleted());
    let replies = api
        .decision_comment_replies(DECISION, "root-1", Some("after"))
        .unwrap();
    assert_eq!(
        replies.items[0].parent_comment_id.as_deref(),
        Some("root-1")
    );
    assert_eq!(replies.items[0].author.user_id, ALEX);
    let requests = mock.requests();
    assert_eq!(
        requests[0].path,
        format!("/api/v1/decisions/{DECISION}/comments?limit=50")
    );
    assert_eq!(
        requests[1].path,
        format!("/api/v1/decisions/{DECISION}/comments/root-1/replies?limit=100&cursor=after")
    );
}

#[test]
fn comment_writes_send_versions_once() {
    let mock = Mock::new(
        |request| match (request.method.as_str(), request.path.as_str()) {
            ("POST", path) if path.ends_with("/delete") => {
                (200, comment("root-1", None, 5).to_string())
            }
            ("POST", _) => (201, comment("new-1", Some("root-1"), 1).to_string()),
            _ => (200, comment("root-1", None, 4).to_string()),
        },
    );
    let api = client(&mock);
    let posted = api
        .post_decision_comment(DECISION, "Agreed.\r\n", Some("root-1"))
        .unwrap();
    assert_eq!(posted.id, "new-1");
    let edited = api
        .edit_decision_comment(DECISION, "root-1", 3, "Edited")
        .unwrap();
    assert_eq!(edited.version, 4);
    api.delete_decision_comment(DECISION, "root-1", 4).unwrap();
    let requests = mock.requests();
    let bodies: Vec<Value> = requests
        .iter()
        .map(|request| serde_json::from_str(&request.body).unwrap())
        .collect();
    assert_eq!(
        bodies[0],
        json!({"body": "Agreed.\n", "parentCommentId": "root-1"})
    );
    assert_eq!(requests[1].method, "PUT");
    assert_eq!(bodies[1], json!({"body": "Edited", "version": 3}));
    assert_eq!(
        requests[2].path,
        format!("/api/v1/decisions/{DECISION}/comments/root-1/delete")
    );
    assert_eq!(bodies[2], json!({"version": 4}));
    assert_eq!(
        api.post_decision_comment(DECISION, "  ", None).err(),
        Some(DecisionCommentError::Invalid)
    );
    assert_eq!(mock.requests().len(), 3, "an empty comment is never sent");
}

#[test]
fn comment_refusals_read_in_plain_words_and_are_never_replayed() {
    for (status, expected) in [
        (403, DecisionCommentError::Forbidden),
        (404, DecisionCommentError::Unavailable),
        (409, DecisionCommentError::Conflict),
        (422, DecisionCommentError::Refused),
        (500, DecisionCommentError::Unconfirmed),
    ] {
        let mock = Mock::with_headers(move |_| (status, problem(), "{}".into()));
        let api = client(&mock);
        assert_eq!(
            api.edit_decision_comment(DECISION, "root-1", 1, "x").err(),
            Some(expected)
        );
        assert_eq!(
            api.delete_decision_comment(DECISION, "root-1", 1).err(),
            Some(expected)
        );
        assert_eq!(mock.requests().len(), 2);
    }
}

#[test]
fn mention_candidates_prefer_the_project_roster_and_fall_back_to_people() {
    let roster = Mock::new(|request| {
        assert!(
            request
                .path
                .starts_with("/api/v1/projects/project-1/members")
        );
        (
            200,
            json!({"version": 1, "nextCursor": null,
                "items": [{"userId": ALEX, "displayName": "Alex", "role": "contributor"}]})
            .to_string(),
        )
    });
    let people = client(&roster)
        .mention_candidates(Some("project-1"))
        .unwrap();
    assert_eq!(people.len(), 1);
    assert_eq!(people[0].name, "Alex");
    let refused = Mock::with_headers(|request| {
        if request.path.contains("/members") {
            return (403, problem(), "{}".into());
        }
        assert!(request.path.starts_with("/api/v1/users"));
        let users = vec![
            json!({"id": ALEX, "displayName": "Alex", "kind": "human"}),
            json!({"id": "agent-1", "displayName": "Build agent", "kind": "agent"}),
            json!({"id": "system-1", "displayName": "System", "kind": "system"}),
        ];
        (200, Vec::new(), page(users, None))
    });
    let people = client(&refused)
        .mention_candidates(Some("project-1"))
        .unwrap();
    let names: Vec<_> = people
        .iter()
        .map(|person| (person.name.as_str(), person.agent))
        .collect();
    assert_eq!(names, [("Alex", false), ("Build agent", true)]);
    assert_eq!(refused.requests().len(), 2);
}
