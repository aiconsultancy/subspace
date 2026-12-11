use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use crate::PageRequest;
use crate::model::{NotificationFilter, NotificationFrom, NotificationType, UnreadGroup};

const ID: &str = "0b0e8f8e-4f43-5e7e-9a4e-1f3c2b6a7d10";

/// A notification with every field of the OpenAPI `Notification` schema.
fn notification(id: &str, kind: &str, actor_kind: Value) -> Value {
    json!({
        "id": id,
        "type": kind,
        "title": "Draft the release checklist",
        "body": "Grace Fixture mentioned you.",
        "isRead": false,
        "createdAt": "2026-12-10T09:41:00.000Z",
        "actionUrl": format!("/api/v1/issues/{ID}"),
        "relatedEntityType": "Issue",
        "relatedEntityId": ID,
        "issueId": ID,
        "decisionId": null,
        "commentId": null,
        "actorUserId": "6a1f0d36-7a45-5b89-8d0e-6c2b9a4f1e22",
        "actorKind": actor_kind,
        "changeId": "f7d0a1c4-2b3e-5f60-9a1b-2c3d4e5f6a7b",
    })
}

#[test]
fn a_page_reads_every_type_an_unknown_one_and_a_change_no_one_made() {
    let mock = Mock::new(|_| {
        let items = json!([
            notification("n-1", "mentioned", json!("human")),
            notification("n-2", "issueCommentAdded", json!("agent")),
            notification("n-3", "issueArchived", Value::Null),
        ]);
        (
            200,
            json!({"items": items, "nextCursor": "next"}).to_string(),
        )
    });
    let filter = NotificationFilter {
        types: vec![NotificationType::Mentioned, NotificationType::IssueAssigned],
        from: Some(NotificationFrom::People),
        important: true,
    };
    let page = super::client(&mock)
        .notifications(&filter, true, &PageRequest::default())
        .unwrap();
    assert_eq!(page.next_cursor.as_deref(), Some("next"));
    let [mention, comment, unknown] = page.items.as_slice() else {
        panic!("three notifications");
    };
    assert_eq!(mention.kind(), Some(NotificationType::Mentioned));
    assert_eq!(mention.from(), NotificationFrom::People);
    assert!(mention.important());
    assert_eq!(comment.from(), NotificationFrom::Agents);
    assert!(!comment.important(), "an agent's comment is not important");
    assert_eq!(unknown.kind(), None);
    assert_eq!(unknown.type_name, "issueArchived");
    assert_eq!(unknown.from(), NotificationFrom::Agents);
    assert_eq!(mention.issue_id.as_deref(), Some(ID));
    assert!(
        !format!("{mention:?}").contains("checklist"),
        "titles stay out of logs"
    );
    assert_eq!(
        mock.requests()[0].path,
        "/api/v1/notifications?limit=50&types=mentioned%2CissueAssigned&from=people&important=true&unreadOnly=true"
    );
}

#[test]
fn unread_counts_say_which_groups_are_important() {
    let mock = Mock::new(|_| {
        let groups = json!([
            {"type": "issueCommentAdded", "from": "agents", "count": 4},
            {"type": "issueAssigned", "from": "agents", "count": 1},
            {"type": "issueStateChanged", "from": "people", "count": 2},
        ]);
        (200, json!({"total": 7, "groups": groups}).to_string())
    });
    let counts = super::client(&mock).notification_counts().unwrap();
    assert_eq!(counts.total, 7);
    let important: Vec<bool> = counts.groups.iter().map(UnreadGroup::important).collect();
    assert_eq!(important, [false, true, true]);
    assert_eq!(
        counts.groups[1],
        UnreadGroup::new(NotificationType::IssueAssigned, NotificationFrom::Agents, 1)
    );
    assert_eq!(
        mock.requests()[0].path,
        "/api/v1/notifications/unread-counts"
    );
}

#[test]
fn marking_names_one_notification_or_only_what_the_filter_narrows() {
    let mock = Mock::new(|request| {
        if request.path.ends_with("/read-all") {
            (200, json!({"count": 3}).to_string())
        } else {
            (
                200,
                notification("n-1", "mentioned", json!("human")).to_string(),
            )
        }
    });
    let client = super::client(&mock);
    assert!(!client.mark_notification("n-1", true).unwrap().is_read);
    client.mark_notification("n-1", false).unwrap();
    assert_eq!(
        client
            .mark_notifications_read(&NotificationFilter::default())
            .unwrap(),
        3
    );
    let agents = NotificationFilter {
        types: vec![NotificationType::IssueCommentAdded],
        from: Some(NotificationFrom::Agents),
        important: false,
    };
    client.mark_notifications_read(&agents).unwrap();
    let requests = mock.requests();
    let paths: Vec<_> = requests
        .iter()
        .map(|request| request.path.as_str())
        .collect();
    assert_eq!(
        paths,
        [
            "/api/v1/notifications/n-1/read",
            "/api/v1/notifications/n-1/unread",
            "/api/v1/notifications/read-all",
            "/api/v1/notifications/read-all",
        ]
    );
    assert!(requests.iter().all(|request| request.method == "POST"));
    let body = |index: usize| serde_json::from_str::<Value>(&requests[index].body).unwrap();
    assert_eq!(body(2), json!({}));
    assert_eq!(
        body(3),
        json!({"types": ["issueCommentAdded"], "from": "agents"})
    );
}

#[test]
fn the_unread_ids_a_mark_covers_are_read_across_pages() {
    let mock = Mock::new(|request| {
        if request.path.contains("cursor=second") {
            let items = json!([notification("n-3", "mentioned", json!("human"))]);
            (200, json!({"items": items, "nextCursor": null}).to_string())
        } else {
            let items = json!([
                notification("n-1", "mentioned", json!("human")),
                notification("n-2", "issueAssigned", json!("agent")),
            ]);
            (
                200,
                json!({"items": items, "nextCursor": "second"}).to_string(),
            )
        }
    });
    let filter = NotificationFilter {
        important: true,
        ..NotificationFilter::default()
    };
    let ids = super::client(&mock)
        .unread_notification_ids(&filter)
        .unwrap();
    assert_eq!(ids, ["n-1", "n-2", "n-3"]);
    let requests = mock.requests();
    assert_eq!(
        requests[0].path,
        "/api/v1/notifications?limit=200&important=true&unreadOnly=true"
    );
    assert!(
        requests[1]
            .path
            .ends_with("&cursor=second&important=true&unreadOnly=true")
    );
}

#[test]
fn following_an_issue_sends_the_choice_and_reads_what_the_api_confirmed() {
    let mock = Mock::new(|_| {
        (
            200,
            json!({"issueId": ID, "subscribed": false, "explicitChoice": true}).to_string(),
        )
    });
    let change = super::client(&mock)
        .set_issue_subscription("SUB-2", false)
        .unwrap();
    assert_eq!(change.issue_id, ID);
    assert!(!change.subscription.subscribed);
    assert!(change.subscription.explicit_choice);
    let request = &mock.requests()[0];
    assert_eq!(
        (request.method.as_str(), request.path.as_str()),
        ("PUT", "/api/v1/issues/SUB-2/subscription")
    );
    assert_eq!(
        serde_json::from_str::<Value>(&request.body).unwrap(),
        json!({"subscribed": false})
    );
}

#[test]
fn the_actors_read_every_page_of_people_and_agents() {
    let mock = Mock::new(|request| {
        if request.path.contains("cursor=next") {
            let items = json!([{"id": "agent-1", "displayName": "Orbit Fixture", "kind": "agent"}]);
            (200, json!({"items": items, "nextCursor": null}).to_string())
        } else {
            let items = json!([{"id": "person-1", "displayName": "Grace Fixture", "kind": "human", "email": null}]);
            (
                200,
                json!({"items": items, "nextCursor": "next"}).to_string(),
            )
        }
    });
    let actors = super::client(&mock).notification_actors().unwrap();
    let names: Vec<_> = actors
        .iter()
        .map(|actor| actor.display_name.as_str())
        .collect();
    assert_eq!(names, ["Grace Fixture", "Orbit Fixture"]);
    assert_eq!(actors[1].kind.as_deref(), Some("agent"));
    assert_eq!(mock.requests()[0].path, "/api/v1/users?limit=200");
}
