//! A service with one document that keeps what is written to it, as each kind
//! of server answers.

mod comments;
mod drafts;
mod favourites;
mod pages;
mod replies;
mod reviews;
mod templates;

use std::{
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicU32, Ordering},
        mpsc::Receiver,
    },
};

use serde_json::{Value, json};
use subspace_api_client::{Client, OpenStream};
use subspace_framework::client_test_support::Mock;

pub(crate) use self::{
    comments::ServiceComments,
    pages::ServicePage,
    replies::{used_by_issue, used_by_project},
};
use self::{
    drafts::ServiceDraft,
    replies::{issue, page, person, sent, types},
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
    /// What was sent to make a document, each time.
    pub(crate) created: Vec<Value>,
    /// What the service says it has.
    pub(crate) favourites: Vec<String>,
    pub(crate) templates: Vec<Value>,
    pub(crate) templates_fail: bool,
    pub(crate) features: Vec<&'static str>,
    pub(crate) uses: Vec<Value>,
    pub(crate) without_home: bool,
    pub(crate) home_id: &'static str,
    /// Whether the person may no longer see it.
    pub(crate) gone: bool,
    /// The ID of the document's type.
    pub(crate) kind_id: Option<String>,
    pub(crate) draft: Option<ServiceDraft>,
    /// The shared draft, independent of the person's private draft.
    pub(crate) shared_draft: Value,
    /// Whether the service keeps drafts.
    pub(crate) drafts: bool,
    tokens: u32,
    /// The refusal of the next write.
    pub(crate) refusal: Option<(u16, Value)>,
    /// Drops every connection.
    pub(crate) offline: bool,
    /// Drops the connection of the next publication or comment once it is done.
    pub(crate) loses_reply: bool,
    /// Opens the stream of updates once the test says so. There is none without.
    pub(crate) updates: Option<Receiver<()>>,
    /// `None` for a service without comments on documents.
    pub(crate) comments: Option<ServiceComments>,
    /// How many writes changed a comment.
    commented: usize,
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
            created: Vec::new(),
            favourites: Vec::new(),
            templates: Vec::new(),
            templates_fail: false,
            features: vec!["documentNesting"],
            uses: Vec::new(),
            without_home: false,
            home_id: "project-sub",
            gone: false,
            kind_id: None,
            draft: None,
            shared_draft: Value::Null,
            drafts: kind == Kind::Subspace,
            tokens: 0,
            refusal: None,
            offline: false,
            loses_reply: false,
            updates: None,
            comments: None,
            commented: 0,
        }
    }
}

impl Service {
    pub(crate) fn start(kind: Kind) -> Self {
        let record = Arc::new(Mutex::new(Stored::new(kind)));
        let replies = record.clone();
        let mock = Mock::with_headers(move |request| {
            let mut record = replies.lock().unwrap();
            if request.path.contains("/updates?")
                && let Some(opens) = record.updates.take()
            {
                drop(record);
                _ = opens.recv();
                let headers = vec![("content-type".into(), "text/event-stream".into())];
                return (200, headers, "event: ready\ndata: null\n\n".into());
            }
            if record.offline {
                return (0, Vec::new(), String::new());
            }
            let body = serde_json::from_str(&request.body).unwrap_or_default();
            let before = record.revisions.len() + record.commented;
            let reply = record.answer(&request.method, &request.path, &body);
            let written = record.revisions.len() + record.commented > before;
            if written && std::mem::take(&mut record.loses_reply) {
                return (0, Vec::new(), String::new());
            }
            sent(reply)
        });
        let api = format!("{}/api", mock.base_url());
        let client = match kind {
            Kind::Nett => Client::nett_loopback(&api, Some(ORG), None),
            Kind::Subspace | Kind::Older => Client::loopback(&api, None),
        };
        STAND_IN.set(Some(client.unwrap().without_live()));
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

    /// From here on the Space's client follows live updates, as the app's
    /// does. The service has none, so the answer stands in for an open stream.
    pub(crate) fn follow_updates(&self) -> OpenStream {
        let api = format!("{}/api", self.mock.base_url());
        let client = Client::loopback(&api, None).unwrap();
        let stream = client.open_stream();
        STAND_IN.set(Some(client));
        stream
    }

    /// How many times it was asked who is signed in.
    pub(crate) fn asked_who(&self) -> usize {
        let requests = self.mock.requests();
        requests
            .iter()
            .filter(|seen| route(&seen.path) == "/me")
            .count()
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
        match (method, route) {
            ("GET", "/me" | "/auth/context") => return (200, self.identity()),
            ("GET", "/desktop/capabilities") => {
                return (200, json!({"features": self.features()}));
            }
            ("GET", _) if route.starts_with("/issues/") => return issue(route),
            ("GET", "/document-types") if self.kind != Kind::Older => return (200, types()),
            _ => {}
        }
        if self.kind == Kind::Older {
            return self.older(route);
        }
        if let Some(id) = route.strip_prefix("/me/document-favourites") {
            return self.answer_favourites(method, id, query, body);
        }
        if route == "/document-templates" {
            return self.answer_templates(query);
        }
        if route.starts_with("/document-references/project/") {
            return (200, self.list());
        }
        if let Some(reply) = self.answer_pages((method, route), query, body) {
            return reply;
        }
        self.answer_document(method, route, query, body)
    }

    fn answer_document(&mut self, method: &str, route: &str, query: &str, body: &Value) -> Reply {
        let document = format!("/documents/{DOCUMENT}");
        let action = route.strip_prefix(&document);
        let Some(action) = action.filter(|_| !self.gone) else {
            let draft = format!("/projects/project-sub/document-drafts/project/{DOCUMENT}");
            return match route.strip_prefix(&draft) {
                Some(action) => self.answer_draft(method, action, body),
                None => (404, json!({"detail": "Not found."})),
            };
        };
        if let Some(reply) = self.answer_comments(method, action, query, body) {
            return reply;
        }
        if matches!(
            action,
            "/drafts" | "/review-requests" | "/review-requests/verdicts"
        ) {
            return self.answer_review(method, action, body);
        }
        if method == "GET" {
            return self.read(action, query);
        }
        if let Some(refusal) = self.refusal.take() {
            return refusal;
        }
        self.write(action, body)
    }

    fn features(&self) -> Vec<&str> {
        let comments = self.comments.as_ref().map(|_| "documentComments");
        self.features.iter().copied().chain(comments).collect()
    }

    fn identity(&self) -> Value {
        let mut me = json!({"userId": "ada", "kind": "human", "displayName": "Ada Kim"});
        if self.kind == Kind::Subspace {
            me["features"] = json!([&["documents"], &self.features()[..]].concat());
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
}
