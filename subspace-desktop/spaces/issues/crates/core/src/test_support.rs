//! Fictional Subspace API records for tests, built from JSON because the
//! client's DTOs are `#[non_exhaustive]`. The desktop's Space uses these too,
//! through its `test-support` feature, so a fixture has one definition.

use serde_json::{Value, json};
use subspace_api_client::hub::{LiveStatus, ScopeGeneration};
use subspace_api_client::model::{IssueListItem, Project};

use crate::list_parts::ListId;
use crate::listing::{IssueGroup, ListSnapshot, Listing, More, Status};
use crate::model::StateKind;
use crate::scope::Access;
use crate::sync::HubView;

pub fn project(key: &str, name: &str, archived: bool) -> Project {
    serde_json::from_value(json!({
        "id": format!("project-{key}"),
        "key": key,
        "name": name,
        "defaultStateId": "state-todo",
        "archivedAt": archived.then_some("2026-10-01T00:00:00Z"),
        "states": [],
    }))
    .unwrap()
}

/// An issue in state `state` of type `kind`; `extra` overrides any field.
// qual:allow(complexity, error_handling) reason: "The fixture's JSON is written in this file and must parse; a malformed fixture is a test bug."
pub fn issue(identifier: &str, title: &str, state: (&str, &str), extra: Value) -> IssueListItem {
    let mut value = json!({
        "id": format!("id-{identifier}"),
        "identifier": identifier,
        "projectId": "project-SUB",
        "projectKey": "SUB",
        "type": "issue",
        "title": title,
        "summary": "Keep the work visible so the team can understand its purpose before opening the description.",
        "state": {"id": format!("state-{}", state.1), "name": state.0, "type": state.1},
        "assignee": null,
        "priority": 0,
        "labels": [],
        "blocked": false,
        "createdAt": "2026-11-01T09:00:00Z",
        "updatedAt": "2026-11-14T09:00:00Z",
        "version": 1,
        "commentCount": 0,
        "todoCounts": {"total": 0, "done": 0},
        "lastActivityAt": "2026-11-14T09:00:00Z",
    });
    if let (Some(base), Value::Object(extra)) = (value.as_object_mut(), extra) {
        base.extend(extra);
    }
    serde_json::from_value(value).unwrap()
}

/// One list row as the desktop's offline API fixture serves it.
pub fn row(id: &str, title: &str) -> Value {
    json!({"id":id,"identifier":format!("SUB-{id}"),"projectId":"project-SUB","projectKey":"SUB",
        "type":"issue","title":title,"summary":if id == "1" { None } else { Some("Keep fixture issues readable so people can understand the work before opening its description.") },"state":{"id":"state-started","name":"In Progress","type":"started"},
        "priority":2,"labels":[],"blocked":false,"createdAt":"2026-11-01T00:00:00Z",
        "updatedAt":"2026-11-01T00:00:00Z","lastActivityAt":"2026-11-01T00:00:00Z",
        "version":1,"commentCount":0,"todoCounts":{"total":0,"done":0}})
}

/// A group of `rows` sample issues in one workflow state.
pub fn group(key: &str, name: &str, kind: StateKind, rows: usize) -> IssueGroup {
    IssueGroup {
        index: 0,
        key: key.into(),
        name: name.into(),
        kind,
        total: Some(rows as u32),
        rows: (0..rows)
            .map(|n| {
                issue(
                    &format!("SUB-{}", 100 + n),
                    "Sample issue",
                    (name, "started"),
                    json!({}),
                )
            })
            .collect(),
        more: More::None,
    }
}

/// A fictional person, as a record names an owner, assignee or creator.
pub fn person(name: &str) -> Value {
    json!({"userId": format!("user-{name}"), "displayName": name, "isFormerMember": false, "kind": "human"})
}

/// A hub view carrying only this list, for the Space's tests.
pub fn view(access: Access, projects: Vec<Project>, groups: Option<Vec<IssueGroup>>) -> HubView {
    HubView {
        profile_name: "Fixture".into(),
        access,
        projects,
        live: LiveStatus::Off,
        list: ListSnapshot {
            groups,
            list_project: None,
            read_at: None,
            list: Some(ListId {
                generation: ScopeGeneration::default(),
                installation: 1,
            }),
            request_revision: 0,
            status: Status::Idle,
            hidden_subissues_count: None,
            my_issues_count: None,
        },
    }
}

/// A settled read of these groups for the list `listing` already follows,
/// with its revision and counts, for a test to adopt as a hub snapshot.
// qual:test_helper
pub fn list_snapshot(listing: &Listing, groups: Vec<IssueGroup>) -> ListSnapshot {
    listing.settled_read(groups)
}

/// The counts the hub reports for the list, as a test saves them.
pub fn set_counts(listing: &mut Listing, hidden: Option<u32>, my: Option<u32>) {
    listing.set_counts(hidden, my);
}

/// When the list was read, as a test ages it.
pub fn set_read_at(listing: &mut Listing, read_at: std::time::Instant) {
    listing.set_read_at(read_at);
}

/// Forget the rows while keeping what the list remembers of its paging.
pub fn forget_groups(listing: &mut Listing) {
    listing.forget_groups();
}
