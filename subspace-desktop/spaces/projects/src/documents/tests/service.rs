//! A service with one document that keeps what is written to it, as each kind
//! of server answers.

mod drafts;
mod pages;
mod replies;

use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU32, Ordering},
    },
};

use serde_json::{Value, json};
use subspace_api_client::Client;
use subspace_framework::client_test_support::Mock;

pub(crate) use self::pages::ServicePage;
pub(crate) use self::replies::{used_by_issue, used_by_project};
use self::{
    drafts::ServiceDraft,
    replies::{issue, kind, page, person, sent, types},
};
use crate::{documents::draft::DIRECTORY, requests::STAND_IN};

const ORG: &str = "00000000-0000-4000-8000-000000000001";
pub(crate) const DOCUMENT: &str = "00000000-0000-4000-8000-000000000003";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Subspace,
    Nett,
    /// A Subspace API from before documents had revisions, uses and edits.
    Older,
}

/// The kinds that have everything.
pub(crate) const SHARED: [Kind; 2] = [Kind::Subspace, Kind::Nett];

/// Every request of the Space goes to it until it is dropped, and the drafts
/// of this computer are in a folder of its own.
pub(crate) struct Service {
    record: Arc<Mutex<Stored>>,
    mock: Mock,
    directory: PathBuf,
}

/// The document as the service keeps it.
pub(crate) struct Stored {
    kind: Kind,
    /// Title, text and who saved it, revision 1 first.
    pub(crate) revisions: Vec<(String, String, &'static str)>,
    pub(crate) version: u32,
    pub(crate) archived: bool,
    pub(crate) below: u32,
    /// The other documents, in the order of their places.
    pub(crate) pages: Vec<ServicePage>,
    /// What the service says it has.
    pub(crate) features: Vec<&'static str>,
    pub(crate) uses: Vec<Value>,
    /// Whether the person may no longer see it.
    pub(crate) gone: bool,
    /// The ID of the document's type.
    pub(crate) kind_id: Option<String>,
    pub(crate) draft: Option<ServiceDraft>,
    /// Whether the service keeps drafts.
    pub(crate) drafts: bool,
    tokens: u32,
    /// The refusal of the next write.
    pub(crate) refusal: Option<(u16, Value)>,
    /// Drops every connection.
    pub(crate) offline: bool,
    /// Drops the connection of the next publication once it is done.
    pub(crate) loses_reply: bool,
}

type Reply = (u16, Value);

impl Stored {
    /// Two revisions, the second of them current.
    fn new(kind: Kind) -> Self {
        Self {
            kind,
            revisions: vec![
                revision("Runbook", "Check the build.\n\nThen ship it.", "Ada Kim"),
                revision(
                    "Runbook",
                    "Check the build twice.\n\nThen ship it.",
                    "Mira Fenwick",
                ),
            ],
            version: 2,
            archived: false,
            below: 0,
            pages: Vec::new(),
            features: vec!["documentNesting"],
            uses: Vec::new(),
            gone: false,
            kind_id: None,
            draft: None,
            drafts: kind == Kind::Subspace,
            tokens: 0,
            refusal: None,
            offline: false,
            loses_reply: false,
        }
    }
}

impl Service {
    pub(crate) fn start(kind: Kind) -> Self {
        let record = Arc::new(Mutex::new(Stored::new(kind)));
        let replies = record.clone();
        let mock = Mock::with_headers(move |request| {
            let mut record = replies.lock().unwrap();
            if record.offline {
                return (0, Vec::new(), String::new());
            }
            let body = serde_json::from_str(&request.body).unwrap_or_default();
            let before = record.revisions.len();
            let reply = record.answer(&request.method, &request.path, &body);
            if record.revisions.len() > before && std::mem::take(&mut record.loses_reply) {
                return (0, Vec::new(), String::new());
            }
            sent(reply)
        });
        let api = format!("{}/api", mock.base_url());
        let client = match kind {
            Kind::Nett => Client::nett_loopback(&api, Some(ORG), None),
            Kind::Subspace | Kind::Older => Client::loopback(&api, None),
        };
        STAND_IN.set(Some(client.unwrap()));
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let name = format!(
            "document-draft-tests-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let directory = std::env::temp_dir().join(name);
        DIRECTORY.set(Some(directory.clone()));
        Self {
            record,
            mock,
            directory,
        }
    }

    pub(crate) fn record(&self) -> MutexGuard<'_, Stored> {
        self.record.lock().unwrap()
    }

    /// How many requests it was sent.
    pub(crate) fn requests(&self) -> usize {
        self.mock.requests().len()
    }

    /// The writes it was sent, such as `POST /documents/…/archive`.
    pub(crate) fn writes(&self) -> Vec<String> {
        let writes = self.mock.requests().into_iter();
        writes
            .filter(|request| request.method != "GET")
            .map(|request| format!("{} {}", request.method, route(&request.path)))
            .collect()
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        STAND_IN.set(None);
        DIRECTORY.set(None);
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

/// The path without what the kinds of server put before it.
fn route(path: &str) -> &str {
    let organisation = format!("/api/v1/orgs/{ORG}");
    path.strip_prefix(&organisation)
        .or_else(|| path.strip_prefix("/api/v1"))
        .unwrap_or(path)
}

fn revision(title: &str, content: &str, by: &'static str) -> (String, String, &'static str) {
    (title.into(), content.into(), by)
}

impl Stored {
    /// Someone publishes a revision.
    pub(crate) fn publish(&mut self, title: &str, content: &str, by: &'static str) {
        self.revisions.push(revision(title, content, by));
        self.version += 1;
    }

    fn answer(&mut self, method: &str, path: &str, body: &Value) -> Reply {
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let route = route(path);
        let document = format!("/documents/{DOCUMENT}");
        match (method, route) {
            ("GET", "/me" | "/auth/context") => return (200, self.identity()),
            ("GET", "/desktop/capabilities") => {
                return (200, json!({"features": self.features}));
            }
            ("GET", _) if route.starts_with("/issues/") => return issue(route),
            ("GET", "/document-types") if self.kind != Kind::Older => return (200, types()),
            _ => {}
        }
        if self.kind == Kind::Older {
            return self.older(route);
        }
        if route.starts_with("/document-references/project/") {
            return (200, self.list());
        }
        if let Some(reply) = self.answer_pages((method, route), query, body) {
            return reply;
        }
        let action = route.strip_prefix(&document);
        let Some(action) = action.filter(|_| !self.gone) else {
            let draft = format!("/projects/project-sub/document-drafts/project/{DOCUMENT}");
            return match route.strip_prefix(&draft) {
                Some(action) => self.answer_draft(method, action, body),
                None => (404, json!({"detail": "Not found."})),
            };
        };
        if method == "GET" {
            return self.read(action, query);
        }
        if let Some(refusal) = self.refusal.take() {
            return refusal;
        }
        self.write(action, body)
    }

    fn identity(&self) -> Value {
        let mut me = json!({"userId": "ada", "kind": "human", "displayName": "Ada Kim"});
        if self.kind == Kind::Subspace {
            let documents = std::iter::once(&"documents");
            me["features"] = json!(documents.chain(&self.features).collect::<Vec<_>>());
        }
        me
    }

    /// What an older service has: the project's documents, and their text.
    fn older(&self, route: &str) -> Reply {
        if route.ends_with("/documents") {
            return (200, self.list());
        }
        if !route.ends_with(DOCUMENT) {
            return (404, json!({"detail": "Not found."}));
        }
        let (title, content, _) = self.revisions.last().unwrap();
        let document = json!({
            "title": title, "content": content, "revisionNumber": self.revisions.len()
        });
        (200, document)
    }

    /// The project's documents: this one, and the pages.
    fn list(&self) -> Value {
        let mut rows = vec![self.row()];
        rows.extend(self.pages.iter().map(|page| page.row(self)));
        json!({"version": 1, "canChangeReferences": true, "items": rows, "nextCursor": null})
    }

    fn read(&self, action: &str, query: &str) -> Reply {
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

    fn write(&mut self, action: &str, body: &Value) -> Reply {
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

    fn document(&self) -> Value {
        let (title, content, by) = self.revisions.last().unwrap();
        json!({
            "id": DOCUMENT, "orgId": ORG, "title": title, "content": content,
            "version": self.version, "revisionNumber": self.revisions.len(),
            "lastSavedAt": "2026-12-18T10:00:00Z", "lastSavedBy": person(by),
            "archivedAt": self.archived.then_some("2026-12-20T10:00:00Z"),
            "documentType": self.kind_id.as_ref().map(|id| kind(id)), "childCount": self.below(),
            "home": {"kind": "project", "id": "project-sub", "name": "Subspace fixture"}
        })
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
