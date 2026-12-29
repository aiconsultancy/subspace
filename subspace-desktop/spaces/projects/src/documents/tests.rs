mod archive;
mod history;
pub(crate) mod service;

use std::{cell::RefCell, rc::Rc};

use gpui_kit::{Entity, VisualTestContext, test::TestWindowExt as _};
use subspace_api_client::documents::{DocumentContent, ProjectDocument};
use subspace_framework::dashboard::DashboardEvent;

use super::*;
use crate::view::tests::{settle, writable_record};

/// A project document as a list or the overview shows it.
pub(crate) fn row(id: &str, title: &str) -> ProjectDocument {
    ProjectDocument {
        id: id.into(),
        title: title.into(),
        revision_number: 1,
        archived_at: None,
        document_type: None,
        last_edited_at: None,
        already_referenced: false,
        version: None,
        home: None,
    }
}

/// Its text, long enough to scroll.
pub(crate) fn content(title: &str) -> DocumentContent {
    DocumentContent {
        issue_id: None,
        title: title.into(),
        content: "Notes about the fixture project.\n\n".repeat(60),
        revision: 1,
    }
}

impl Documents {
    /// Shows `items` as the project's documents, as a read of them would.
    pub(crate) fn seed_list(&mut self, items: Vec<ProjectDocument>) {
        self.list = Some(ProjectDocuments {
            version: 1,
            can_change_references: true,
            items,
            next_cursor: None,
        });
    }

    /// Shows one of the project's issue documents, as a read of them would.
    pub(crate) fn seed_issue_document(&mut self, reference: &str, title: &str) {
        self.issues = true;
        let page = serde_json::json!({
            "items": [{
                "reference": reference, "issueReference": "SUB-1", "title": title,
                "type": "spec", "revision": 1, "archivedAt": null
            }],
            "nextCursor": null
        });
        self.matches = Some(serde_json::from_value(page).unwrap());
    }
}

/// Opens the document of the stand-in service in the fixture project.
pub(crate) fn open_served(board: &Entity<Projects>, view: &mut VisualTestContext) {
    settle(view);
    board.update(view, |board, cx| {
        let record = writable_record();
        board.projects = Some(Ok(vec![record.project.clone()]));
        board.selected = Some(record.project.id.clone());
        board.record = Some(Ok(record));
        board.section = ProjectSection::Documents;
        board.active = true;
        board.open_project_document(row(service::DOCUMENT, "Runbook"), cx);
    });
    settle(view);
}

/// What the Space says in toasts from here on.
pub(crate) fn toasts(
    board: &Entity<Projects>,
    view: &mut VisualTestContext,
) -> Rc<RefCell<Vec<String>>> {
    let said = Rc::new(RefCell::new(Vec::new()));
    let heard = said.clone();
    let toasts = view.update(|_, cx| {
        cx.subscribe(board, move |_, event, _| {
            if let DashboardEvent::Toast(toast) = event {
                heard.borrow_mut().push(toast.text.to_string());
            }
        })
    });
    toasts.detach();
    said
}

pub(crate) fn click(id: impl Into<gpui_kit::ElementId>, view: &mut VisualTestContext) {
    view.update(|window, cx| window.click(id, cx));
    settle(view);
}

pub(crate) fn shows(id: &'static str, view: &mut VisualTestContext) -> bool {
    view.update(|window, _| window.try_find(id).is_some())
}

fn open_notes() -> Documents {
    let mut docs = Documents::default();
    docs.open
        .open_for_test(row("notes", "Fixture notes"), content("Fixture notes"));
    docs
}

#[test]
fn a_project_documents_refusal_closes_the_open_documents() {
    let mut docs = open_notes();
    docs.failed_page(false, Error::Network);
    assert!(docs.open.active().is_some());
    docs.failed_page(true, Error::Forbidden);
    assert!(docs.open.active().is_some());
    docs.failed_page(false, Error::Forbidden);
    assert_eq!(docs.open.iter().count(), 0);
}

#[test]
fn the_edit_date_shows_only_for_the_revision_it_is_of() {
    let mut docs = open_notes();
    let edited = "2026-11-28T10:00:00Z".parse().unwrap();
    let mut recent = row("notes", "Fixture notes");
    recent.last_edited_at = Some(edited);
    recent.revision_number = 2;
    docs.recent.result = Some(Ok(vec![recent.clone()]));
    let shown = |docs: &Documents| docs.edited(docs.open.active().unwrap());
    assert_eq!(shown(&docs), None, "revision 1 is open");
    recent.revision_number = 1;
    docs.recent.result = Some(Ok(vec![recent]));
    assert_eq!(shown(&docs), Some(edited));
}
