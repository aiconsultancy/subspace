//! The documents beside the one that has everything: a title, a place in the
//! tree and a version each.

use serde_json::{Value, json};

use super::{DOCUMENT, ORG, Reply, Stored, page, person};

const PROJECT: &str = "project-sub";

pub(crate) struct ServicePage {
    pub(crate) id: String,
    pub(crate) title: String,
    pub(crate) parent: Option<String>,
    pub(crate) version: u32,
    pub(crate) archived: bool,
    /// The project it lives in.
    pub(crate) home: &'static str,
}

impl ServicePage {
    pub(crate) fn new(id: &str, title: &str, parent: Option<&str>) -> Self {
        Self {
            id: id.to_owned(),
            title: title.to_owned(),
            parent: parent.map(str::to_owned),
            version: 1,
            archived: false,
            home: PROJECT,
        }
    }

    pub(super) fn row(&self, service: &Stored) -> Value {
        json!({
            "id": self.id, "title": self.title, "version": self.version, "revisionNumber": 1,
            "lastSavedAt": "2026-12-18T10:00:00Z", "documentType": null,
            "archivedAt": self.archived.then_some("2026-12-20T10:00:00Z"),
            "parentId": self.parent, "childCount": service.child_count(&self.id),
            "home": {"kind": "project", "id": self.home, "name": self.home}
        })
    }

    fn document(&self, service: &Stored) -> Value {
        let mut document = self.row(service);
        document["orgId"] = json!(ORG);
        document["content"] = json!(format!("The text of {}.", self.title));
        document["lastSavedBy"] = person("Mira Fenwick");
        document["path"] = json!(service.path(self.parent.as_deref()));
        document
    }
}

impl Stored {
    /// The row of the one document, which is at the top level.
    pub(super) fn row(&self) -> Value {
        let mut row = self.document();
        row.as_object_mut().unwrap().remove("content");
        row
    }

    fn child_count(&self, id: &str) -> usize {
        let pages = self.pages.iter().filter(|page| !page.archived);
        pages
            .filter(|page| page.parent.as_deref() == Some(id))
            .count()
    }

    pub(super) fn below(&self) -> usize {
        self.child_count(DOCUMENT).max(self.below as usize)
    }

    pub(super) fn page(&self, id: &str) -> Option<&ServicePage> {
        self.pages.iter().find(|page| page.id == id)
    }

    /// The pages from the top level down to `id`.
    fn path(&self, id: Option<&str>) -> Vec<Value> {
        let Some(id) = id else {
            return Vec::new();
        };
        let page = self.page(id);
        let mut path = self.path(page.and_then(|page| page.parent.as_deref()));
        let title = page.map_or(&self.revisions.last().unwrap().0, |page| &page.title);
        path.push(json!({"id": id, "title": title}));
        path
    }

    /// The titles under `parent`, in their order.
    pub(crate) fn under(&self, parent: Option<&str>) -> Vec<String> {
        let pages = self.pages.iter().filter(|page| !page.archived);
        let pages = pages.filter(|page| page.parent.as_deref() == parent);
        pages.map(|page| page.title.clone()).collect()
    }

    /// `None` for what belongs to the one document.
    pub(super) fn answer_pages(
        &mut self,
        (method, route): (&str, &str),
        query: &str,
        body: &Value,
    ) -> Option<Reply> {
        if (method, route) == ("GET", "/documents") {
            return Some(self.branch(query));
        }
        if (method, route) == ("POST", "/documents") {
            return Some(self.refusal.take().unwrap_or_else(|| self.create(body)));
        }
        let route = route.strip_prefix("/documents/")?;
        let (id, action) = route.split_once('/').unwrap_or((route, ""));
        let at = self.pages.iter().position(|page| page.id == id)?;
        if method == "GET" {
            return Some(match action {
                "" => (200, self.pages[at].document(self)),
                _ => page(&[], ""),
            });
        }
        if let Some(refusal) = self.refusal.take() {
            return Some(refusal);
        }
        let version = body.get("version").and_then(Value::as_u64).or_else(|| {
            query
                .split('&')
                .find_map(|part| part.strip_prefix("version=")?.parse().ok())
        });
        if version.is_some_and(|version| version != u64::from(self.pages[at].version)) {
            return Some((409, json!({"detail": "Someone else saved this document."})));
        }
        self.pages[at].version += 1;
        let at = if action == "parent" {
            self.place(at, body)
        } else {
            self.pages[at].archived = action.starts_with("archive");
            at
        };
        let mut page = self.pages[at].document(self);
        if action == "parent" {
            page = json!({"document": page, "outcome": "updated"});
        }
        if std::mem::take(&mut self.loses_reply) {
            return Some((0, Value::Null));
        }
        Some((200, page))
    }

    /// Keeps a new page, last under its parent.
    fn create(&mut self, body: &Value) -> Reply {
        if let Some(reply) = self.template_refusal(body) {
            return reply;
        }
        let title = body["title"].as_str().unwrap();
        let page = ServicePage::new(&format!("new-{title}"), title, body["parentId"].as_str());
        self.created.push(body.clone());
        self.pages.push(page);
        if std::mem::take(&mut self.loses_reply) {
            return (0, Value::Null);
        }
        let page = self.pages.last().unwrap().document(self);
        (201, json!({"document": page, "outcome": "created"}))
    }

    /// The pages of a home under one parent.
    fn branch(&self, query: &str) -> Reply {
        let asked = |name: &str| {
            let mut parts = query.split('&').filter_map(|part| part.split_once('='));
            parts.find(|(key, _)| *key == name).map(|(_, value)| value)
        };
        let home = asked("homeId").unwrap();
        if asked("includeArchived") == Some("true") && asked("parentId").is_none() {
            let pages = self.pages.iter().filter(|page| page.home == home);
            let one = (home == PROJECT && !self.gone).then(|| self.row());
            let rows: Vec<_> = one
                .into_iter()
                .chain(pages.map(|page| page.row(self)))
                .collect();
            return page(&rows, query);
        }
        let parent = asked("parentId").filter(|parent| *parent != "none");
        let pages = self
            .pages
            .iter()
            .filter(|page| !page.archived && page.home == home);
        let pages = pages.filter(|page| page.parent.as_deref() == parent);
        let one = (parent.is_none() && home == PROJECT && !self.archived && !self.gone)
            .then(|| self.row());
        let rows: Vec<_> = one
            .into_iter()
            .chain(pages.map(|page| page.row(self)))
            .collect();
        page(&rows, query)
    }

    /// Puts a page last under its new parent, or beside the one it names.
    fn place(&mut self, at: usize, body: &Value) -> usize {
        let mut page = self.pages.remove(at);
        page.parent = body["parentId"].as_str().map(str::to_owned);
        let beside = |key: &str| {
            let id = body["position"][key].as_str()?;
            self.pages.iter().position(|page| page.id == id)
        };
        let place = beside("before")
            .or_else(|| beside("after").map(|at| at + 1))
            .unwrap_or(self.pages.len());
        self.pages.insert(place, page);
        place
    }
}
