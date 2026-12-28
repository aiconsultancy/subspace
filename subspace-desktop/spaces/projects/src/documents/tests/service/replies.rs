//! What the service says of people, types, lists and issues.

use serde_json::{Value, json};

use super::Reply;

pub(super) fn person(name: &str) -> Value {
    json!({"userId": name.to_lowercase(), "displayName": name})
}

/// Pages of three, so a list longer than that needs Show more.
pub(super) fn page(items: &[Value], query: &str) -> Reply {
    const SIZE: usize = 3;
    let cursor = query
        .split('&')
        .find_map(|part| part.strip_prefix("cursor="));
    let from: usize = cursor.map_or(0, |cursor| cursor.parse().unwrap());
    let to = items.len().min(from + SIZE);
    let next = (to < items.len()).then(|| to.to_string());
    let page = json!({
        "items": items[from..to], "nextCursor": next, "totalCount": items.len()
    });
    (200, page)
}

pub(super) fn kind(id: &str) -> Value {
    json!({"id": id, "name": format!("Type {id}"), "isActive": true, "version": 1})
}

pub(super) fn types() -> Value {
    json!({"items": [kind("guide"), kind("plan")], "canManage": false, "nextCursor": null})
}

/// An issue that is being worked on.
pub(super) fn issue(route: &str) -> Reply {
    let key = route.trim_start_matches("/issues/");
    let issue = json!({
        "id": key, "identifier": key, "projectId": "project-sub", "projectKey": "SUB",
        "type": "issue", "title": "Fixture issue", "priority": 0, "labels": [], "todos": [],
        "state": {"id": "state-1", "name": "In progress", "type": "started"},
        "blocked": false, "version": 1, "commentCount": 0,
        "createdAt": "2026-12-01T00:00:00Z", "updatedAt": "2026-12-01T00:00:00Z",
        "lastActivityAt": "2026-12-01T00:00:00Z", "todoCounts": {"total": 0, "done": 0}
    });
    (200, issue)
}

/// A use of the document by the issue `key`.
pub(crate) fn used_by_issue(key: &str, title: &str) -> Value {
    json!({
        "target": {"kind": "issue", "id": format!("id-{key}")},
        "label": format!("{key}: {title}"), "archived": false,
        "project": {"id": "project-sub", "name": "Subspace fixture"}
    })
}

pub(crate) fn used_by_project(id: &str, label: &str) -> Value {
    json!({
        "target": {"kind": "project", "id": id}, "label": label, "archived": false,
        "project": null
    })
}

/// The reply as it is sent. By its type the client knows the service's own
/// refusals.
pub(super) fn sent((status, reply): Reply) -> (u16, Vec<(String, String)>, String) {
    if reply.is_null() {
        return (status, Vec::new(), String::new());
    }
    let kind = if status < 400 { "json" } else { "problem+json" };
    let kind = ("content-type".to_owned(), format!("application/{kind}"));
    (status, vec![kind], reply.to_string())
}
