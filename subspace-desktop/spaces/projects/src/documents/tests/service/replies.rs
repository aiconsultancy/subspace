//! What the service says of people, types, lists and issues.

use serde_json::{Value, json};

use super::{DOCUMENT, ORG, Reply};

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
    json!({"items": [kind("guide"), kind("plan"), {"id":"retired","name":"Type retired","version":1,"isActive":false}], "canManage": false, "nextCursor": null})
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

impl super::Stored {
    pub(super) fn read(&self, action: &str, query: &str) -> Reply {
        match action {
            "" => (200, self.document()),
            "/revisions" => {
                let numbers = (1..=self.revisions.len()).rev();
                let items: Vec<_> = numbers.map(|number| self.summary(number)).collect();
                page(&items, query)
            }
            "/references" => page(&self.uses, query),
            _ => {
                let number = action.strip_prefix("/revisions/revision-").unwrap();
                (200, self.revision(number.parse().unwrap()))
            }
        }
    }

    fn summary(&self, number: usize) -> Value {
        let (_, _, by) = &self.revisions[number - 1];
        json!({
            "id": format!("revision-{number}"), "number": number,
            "savedAt": "2025-12-09T10:00:00Z", "savedBy": person(by),
            "isCurrent": number == self.revisions.len(),
            "restoredFromRevisionId": null, "restoredFromRevisionNumber": null
        })
    }

    fn revision(&self, number: usize) -> Value {
        let (title, content, _) = &self.revisions[number - 1];
        let mut revision = self.summary(number);
        let text = json!({
            "title": title, "content": content, "documentId": DOCUMENT,
            "documentVersion": self.version, "currentRevisionNumber": self.revisions.len(),
            "isArchived": self.archived, "olderRevisionId": null, "newerRevisionId": null
        });
        let text = text.as_object().unwrap().clone();
        revision.as_object_mut().unwrap().extend(text);
        revision
    }
}

impl super::Stored {
    pub(super) fn write(&mut self, action: &str, body: &Value) -> Reply {
        if body["version"]
            .as_u64()
            .is_some_and(|version| version != u64::from(self.version))
        {
            return (409, json!({"detail": "Someone else saved this document."}));
        }
        self.version += 1;
        match action {
            "/archive" => self.archived = true,
            "/unarchive" => self.archived = false,
            "" => {
                if let Some(kind) = body.get("documentTypeId") {
                    self.kind_id = kind.as_str().map(str::to_owned);
                }
                let text = |key: &str| body[key].as_str().unwrap().to_owned();
                let (title, content) = (text("title"), text("content"));
                let latest = self.revisions.last().unwrap();
                if (&latest.0, &latest.1) != (&title, &content) {
                    self.revisions.push((title, content, "Ada Kim"));
                }
                return self.saved();
            }
            _ => {
                let restored = action.strip_prefix("/revisions/revision-").unwrap();
                let number: usize = restored.trim_end_matches("/restore").parse().unwrap();
                let (title, content, _) = self.revisions[number - 1].clone();
                self.revisions.push((title, content, "Ada Kim"));
                return self.saved();
            }
        }
        (200, self.document())
    }

    fn saved(&self) -> Reply {
        let saved = json!({"document": self.document(), "outcome": "updated"});
        (200, saved)
    }

    pub(super) fn document(&self) -> Value {
        let (title, content, by) = self.revisions.last().unwrap();
        json!({
            "id": DOCUMENT, "orgId": ORG, "title": title, "content": content,
            "version": self.version, "revisionNumber": self.revisions.len(),
            "lastSavedAt": "2026-12-18T10:00:00Z", "lastSavedBy": person(by),
            "archivedAt": self.archived.then_some("2026-12-20T10:00:00Z"),
            "documentType": self.kind_id.as_ref().map(|id| kind(id)), "childCount": self.below(), "subscription": self.subscription(),
            "home": (!self.without_home).then(|| json!({"kind": "project", "id": "project-sub", "name": "Subspace fixture"}))
        })
    }
}
