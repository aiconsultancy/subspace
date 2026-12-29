//! The documents open in the pane's tab strip, each with its own reads and
//! scroll position.

use chrono::{DateTime, Utc};
use gpui_kit::{Context, ScrollHandle, Task, point, px};
use subspace_api_client::{
    Error,
    documents::{CoreDocument, ProjectDocument},
};
use subspace_framework::dashboard::ReturnLocation;

use super::{
    Documents, comments::OpenComments, details::Details, draft::Draft, history::Older,
    published::Published,
};
use crate::{
    Projects,
    requests::{ProjectScope, transient_read},
};

/// In the order they were opened.
#[derive(Default)]
pub(crate) struct OpenDocuments {
    tabs: Vec<OpenDocument>,
    /// The ID of the one the pane shows, or `None` while it shows a section.
    active: Option<String>,
}

pub(crate) struct OpenDocument {
    /// The row it was last opened from.
    pub(crate) row: ProjectDocument,
    pub(crate) content: Option<Published>,
    pub(super) details: Details,
    /// The revision on show in place of the latest.
    pub(super) older: Option<Older>,
    pub(super) draft: Draft,
    /// The search for a draft that the person left.
    pub(super) draft_search: Option<Task<()>>,
    pub(super) review: super::review::Panel,
    pub(super) comments: Option<OpenComments>,
    pub(super) linked_comment: Option<String>,
    /// The choice to follow it, or not to, on its way.
    pub(super) following: Option<Task<()>>,
    pub(crate) error: Option<String>,
    pub(crate) scroll: ScrollHandle,
    pub(super) task: Option<Task<()>>,
}

impl OpenDocument {
    fn new(row: ProjectDocument) -> Self {
        Self {
            row,
            content: None,
            details: Details::default(),
            older: None,
            draft: Draft::None,
            draft_search: None,
            review: Default::default(),
            comments: None,
            linked_comment: None,
            following: None,
            error: None,
            scroll: ScrollHandle::new(),
            task: None,
        }
    }

    pub(crate) fn title(&self) -> &str {
        self.content
            .as_ref()
            .map_or(&self.row.title, Published::title)
    }

    pub(crate) fn revision(&self) -> u32 {
        self.content
            .as_ref()
            .map_or(self.row.revision_number, Published::revision)
    }

    /// What the service keeps of it, where it serves the shared documents.
    pub(super) fn record(&self) -> Option<&CoreDocument> {
        self.content.as_ref()?.record()
    }

    /// Whether the pane shows the latest revision, and not an older one or a
    /// draft.
    pub(super) fn shows_latest(&self) -> bool {
        self.content.is_some()
            && self.older.is_none()
            && self.editing().is_none()
            && !self.review.comparing()
    }

    /// Takes the row it is opened from again. A read that began before `row`
    /// named a newer revision may bring the older one, so it is dropped.
    fn reopen(&mut self, row: ProjectDocument) {
        if row.revision_number > self.row.revision_number {
            self.task = None;
        }
        self.row = row;
    }

    /// A failed read keeps the content, unless the service refused it.
    fn finish(&mut self, result: Result<Published, Error>) {
        match result {
            Ok(content) => self.publish(content),
            Err(error) => {
                self.task = None;
                if !transient_read(error) {
                    self.content = None;
                    self.review = Default::default();
                    self.details = Details::default();
                    self.older = None;
                }
                self.error = Some(error.to_string());
            }
        }
    }

    /// Write replies omit the permission read. A move to another home must
    /// never carry the previous home's permissions with it.
    pub(super) fn show_write(&mut self, mut record: Box<CoreDocument>) {
        if let Some(home) = &mut record.home
            && let Some(previous) = self.record().and_then(|doc| doc.home.as_ref())
            && previous.kind == home.kind
            && previous.id == home.id
            && home.initiative_access.is_none()
        {
            home.initiative_access
                .clone_from(&previous.initiative_access);
        }
        self.publish(Published::from_record(record));
    }

    /// Shows what the service has now. A read still running is older.
    pub(super) fn publish(&mut self, content: Published) {
        self.task = None;
        if self.record().map(|record| record.version)
            != content.record().map(|record| record.version)
        {
            self.review.pause();
        }
        self.content = Some(content);
        self.error = None;
    }

    /// Shows the published text again. A read still running is older than what
    /// became of the draft.
    pub(super) fn end_draft(&mut self) {
        self.task = None;
        self.draft = Draft::None;
        self.show_from_top();
    }

    pub(super) fn show_from_top(&self) {
        self.scroll.set_offset(point(px(0.), px(0.)));
    }
}

impl OpenDocuments {
    pub(crate) fn iter(&self) -> impl Iterator<Item = &OpenDocument> {
        self.tabs.iter()
    }

    pub(crate) fn active(&self) -> Option<&OpenDocument> {
        let active = self.active.as_ref()?;
        self.tabs.iter().find(|tab| tab.row.id == *active)
    }

    pub(super) fn active_mut(&mut self) -> Option<&mut OpenDocument> {
        let active = self.active.clone()?;
        self.get_mut(&active)
    }

    pub(super) fn get_mut(&mut self, id: &str) -> Option<&mut OpenDocument> {
        self.tabs.iter_mut().find(|tab| tab.row.id == id)
    }

    pub(super) fn shows(&self, id: &str) -> bool {
        self.active.as_deref() == Some(id)
    }

    fn contains(&self, id: &str) -> bool {
        self.tabs.iter().any(|tab| tab.row.id == id)
    }

    /// Opens `row`'s document in a tab of its own, or goes to the tab it has.
    fn open(&mut self, row: ProjectDocument) {
        self.active = Some(row.id.clone());
        match self.get_mut(&row.id) {
            Some(tab) => tab.reopen(row),
            None => self.tabs.push(OpenDocument::new(row)),
        }
    }

    /// Shows the section again. The documents keep their tabs.
    pub(crate) fn leave(&mut self) {
        self.active = None;
    }

    fn close(&mut self, id: &str) {
        self.tabs.retain(|tab| tab.row.id != id);
        if self.shows(id) {
            self.leave();
        }
    }

    /// The tabs as another project opens: none shows, and no read is left
    /// running, as its reply would come to the wrong project.
    pub(crate) fn set_aside(mut self) -> Self {
        self.leave();
        for tab in &mut self.tabs {
            tab.task = None;
            tab.details.stop();
            tab.review.pause();
            tab.draft_search = None;
            tab.following = None;
            tab.draft.stop_opening();
            tab.older.take_if(|older| older.reading());
        }
        self
    }

    pub(super) fn busy(&self) -> bool {
        self.tabs.iter().any(|tab| {
            tab.task.is_some()
                || tab.draft_search.is_some()
                || matches!(tab.draft, Draft::Opening { .. })
                || tab.review.reading()
                || tab.details.reading()
        })
    }

    /// Whether a draft is being published, discarded or settled.
    pub(super) fn locked(&self) -> bool {
        self.tabs
            .iter()
            .any(|tab| tab.editing().is_some_and(|editing| editing.locked))
    }

    /// Closes what the service refuses to show. A draft that is open stays.
    pub(super) fn close_refused(&mut self) {
        self.tabs.retain(|tab| tab.editing().is_some());
        if self.active().is_none() {
            self.leave();
        }
    }

    #[cfg(test)]
    pub(crate) fn open_for_test(
        &mut self,
        row: ProjectDocument,
        content: subspace_api_client::documents::DocumentContent,
    ) {
        self.open(row.clone());
        if let Some(tab) = self.get_mut(&row.id) {
            tab.finish(Ok(Published::from_text(content)));
        }
    }
}

impl Documents {
    /// When the revision `document` shows was made, if a read has said. Only
    /// the overview's recent documents carry it.
    pub(crate) fn edited(&self, document: &OpenDocument) -> Option<DateTime<Utc>> {
        let recent = self.recent.result.iter().flatten().flatten();
        std::iter::once(&document.row)
            .chain(recent)
            .filter(|row| row.id == document.row.id && row.revision_number == document.revision())
            .find_map(|row| row.last_edited_at)
    }
}

// qual:allow(coupling, oi) reason: "The Space binds each document's read to its account and project, and shows the document over the open section."
impl Projects {
    /// Opens a document of the project beside the section on show.
    pub(crate) fn open_project_document(&mut self, row: ProjectDocument, cx: &mut Context<Self>) {
        if !self.editing_held() {
            self.documents.open.open(row);
            self.show_open_document(cx);
        }
    }

    /// Goes to the tab of the open document `id`.
    pub(crate) fn show_document(&mut self, id: &str, cx: &mut Context<Self>) {
        if !self.editing_held() && self.documents.open.contains(id) {
            self.documents.open.active = Some(id.to_owned());
            self.show_open_document(cx);
        }
    }

    /// Reads it each time, so a tab does not keep text the service has replaced
    /// or now refuses. What is on show stays until the reply.
    fn show_open_document(&mut self, cx: &mut Context<Self>) {
        self.cancel_document_link();
        self.milestone_pages.detail = None;
        self.milestone_pages.preview = None;
        self.read_open_document(cx);
        cx.notify();
    }

    pub(crate) fn close_document(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.keep_before_closing(id, cx) {
            self.documents.open.close(id);
        }
        cx.notify();
    }

    /// Reads the document the pane shows, unless it is being read.
    pub(crate) fn read_open_document(&mut self, cx: &mut Context<Self>) {
        let open = self.documents.open.active();
        if let Some(tab) = open.filter(|tab| tab.task.is_none()) {
            self.reread_document(tab.row.id.clone(), None, cx);
        }
    }

    /// Reads the open document `id` in place of a read that is running, which
    /// may bring what it was before. The `refusal` that led to it stays on
    /// show with what it brings.
    pub(super) fn reread_document(
        &mut self,
        id: String,
        refusal: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let (Some(scope), Some(tab)) = (
            ProjectScope::selected(self),
            self.documents.open.get_mut(&id),
        ) else {
            return;
        };
        tab.error.clone_from(&refusal);
        let document = id.clone();
        tab.task = Some(scope.spawn(
            move |client, project| Published::read(&client, project, document),
            move |this, result, cx| {
                if let Some(tab) = this.documents.open.get_mut(&id) {
                    tab.finish(result);
                    tab.error = tab.error.take().or(refusal);
                    this.follow_text(&id, cx);
                }
            },
            cx,
        ));
        cx.notify();
    }

    /// Brings what shows beside a document's text up to date with it.
    pub(super) fn follow_text(&mut self, id: &str, cx: &mut Context<Self>) {
        self.compare_older(id, cx);
        self.read_details(id, cx);
        self.read_comments(id, cx);
        self.read_review(id, cx);
        self.follow_draft(id, cx);
        cx.notify();
    }

    pub(crate) fn document_place(&self, document: &OpenDocument) -> Option<ReturnLocation> {
        let project = self.selected.as_ref()?;
        Some(ReturnLocation {
            label: document.title().to_owned().into(),
            key: format!("document:{project}:{}", document.row.id).into(),
        })
    }

    /// Goes back to a document while it still has its tab. A change of
    /// account or access closes them all.
    pub(crate) fn return_to_document(&mut self, key: &str, cx: &mut Context<Self>) -> bool {
        self.follow_account(cx);
        let Some((project, id)) = key
            .strip_prefix("document:")
            .and_then(|place| place.split_once(':'))
        else {
            return false;
        };
        let open = if self.selected.as_deref() == Some(project) {
            Some(&self.documents.open)
        } else {
            self.resumes.get(project).map(|resume| &resume.documents)
        };
        if self.editing_held()
            || !open.is_some_and(|open| open.contains(id))
            || !self.visible_projects().any(|row| row.id == project)
        {
            return false;
        }
        self.select(project, cx);
        self.show_document(id, cx);
        true
    }
}

#[cfg(test)]
mod tests {
    use gpui_kit::Task;

    use super::{Error, OpenDocument, OpenDocuments, ProjectDocument, Published};
    use crate::documents::tests::{content, row};

    #[test]
    fn only_a_write_in_the_same_home_keeps_the_readers_access() {
        let mut tab = OpenDocument::new(row("notes", "Fixture notes"));
        let mut record: super::CoreDocument = serde_json::from_value(serde_json::json!({
            "id": "notes", "orgId": "org", "title": "Fixture notes", "content": "",
            "version": 1, "revisionNumber": 1, "lastSavedAt": "2026-01-03T10:00:00Z",
            "home": {"kind":"initiative", "id":"a", "name":"Example"}
        }))
        .unwrap();
        let mut initial = record.clone();
        initial.home.as_mut().unwrap().initiative_access = Some(
            serde_json::from_value(
                serde_json::json!({"canEditWork":true, "canManageSettings":true}),
            )
            .unwrap(),
        );
        tab.finish(Ok(Published::from_record(Box::new(initial))));
        tab.show_write(Box::new(record.clone()));
        let knows = |tab: &OpenDocument| {
            tab.record()
                .unwrap()
                .home
                .as_ref()
                .unwrap()
                .initiative_access
                .is_some()
        };
        assert!(knows(&tab));
        record.home.as_mut().unwrap().id = "b".into();
        tab.show_write(Box::new(record));
        assert!(!knows(&tab));
    }

    #[test]
    fn a_passing_fault_keeps_the_text_and_a_refusal_removes_it() {
        let mut document = OpenDocument::new(row("notes", "Fixture notes"));
        document.finish(Ok(Published::from_text(content("Fixture notes"))));
        document.finish(Err(Error::Network));
        assert!(document.content.is_some() && document.error.is_some());
        document.finish(Err(Error::Forbidden));
        assert!(document.content.is_none() && document.error.is_some());
    }

    #[test]
    fn a_row_with_a_newer_revision_drops_the_read_that_is_running() {
        let revision = |revision_number| ProjectDocument {
            revision_number,
            ..row("notes", "Fixture notes")
        };
        let mut open = OpenDocuments::default();
        open.open(revision(1));
        open.tabs[0].task = Some(Task::ready(()));
        open.leave();
        open.open(revision(1));
        assert!(open.busy(), "the same revision is on its way");
        open.leave();
        open.open(revision(2));
        assert!(!open.busy(), "revision 2 is read at once");
    }
}
