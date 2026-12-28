//! Writes to the open document itself, and what they leave on show.

use gpui_kit::{AppContext as _, Context, Window};
use subspace_api_client::{
    Client,
    documents::{CoreDocument, DocumentHomeKind, DocumentWriteError},
    projects::PlanningProject,
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use super::{OpenDocument, published::Published};
use crate::{Projects, requests::ProjectScope, view::project_label};

/// A document as a write names it.
pub(super) struct Target {
    pub(super) id: String,
    pub(super) version: u32,
}

// qual:allow(coupling, oi) reason: "The Space binds a write to its account, project and document tab, and holds every move while it runs."
impl Projects {
    pub(crate) fn may_edit(&self, document: &OpenDocument) -> bool {
        document
            .record()
            .is_some_and(|record| self.may_edit_document(record))
    }

    pub(super) fn may_edit_document(&self, document: &CoreDocument) -> bool {
        document.archived_at.is_none()
            && self
                .home_project(document)
                .is_none_or(PlanningProject::can_edit_work)
    }

    /// Archiving and unarchiving are for those who manage the home.
    pub(super) fn may_archive_document(&self, document: &CoreDocument) -> bool {
        self.home_project(document)
            .is_none_or(PlanningProject::can_manage_settings)
    }

    /// The project a document lives in. Nothing here knows what the person
    /// may do in another home, so there the service decides.
    fn home_project(&self, document: &CoreDocument) -> Option<&PlanningProject> {
        let home = document.home.as_ref()?;
        if home.kind != DocumentHomeKind::Project {
            return None;
        }
        self.known_project(&home.id)
    }

    pub(super) fn known_project(&self, id: &str) -> Option<&PlanningProject> {
        let open = self.visible_record().map(|record| &record.project);
        open.into_iter()
            .chain(self.directory_projects())
            .find(|project| project.id == id)
    }

    /// A project's key and name if the app knows it, or the home's own name.
    pub(super) fn home_label(&self, document: &CoreDocument) -> Option<String> {
        let home = document.home.as_ref()?;
        Some(
            self.home_project(document)
                .map_or_else(|| home.name.clone(), project_label),
        )
    }

    pub(super) fn restore_revision(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let older = self
            .documents
            .open
            .active()
            .and_then(|tab| tab.older.as_ref());
        let Some(revision) = older.map(|older| older.revision.clone()) else {
            return;
        };
        self.write_open_document(
            move |client, target| {
                client.restore_document_revision(&target.id, &revision.id, target.version)
            },
            move |document| {
                format!(
                    "Revision {} restored as revision {}.",
                    revision.number, document.revision_number
                )
            },
            window,
            cx,
        );
    }

    /// `said` is what the person reads once `write` has succeeded.
    pub(super) fn write_open_document(
        &mut self,
        write: impl FnOnce(&Client, &Target) -> Result<CoreDocument, DocumentWriteError>
        + Send
        + 'static,
        said: impl FnOnce(&CoreDocument) -> String + 'static,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let record = self.documents.open.active().and_then(OpenDocument::record);
        let (None, Some(scope), Some(record)) =
            (&self.write_task, ProjectScope::selected(self), record)
        else {
            return;
        };
        let target = Target {
            id: record.id.clone(),
            version: record.version,
        };
        let id = target.id.clone();
        let running = scope.clone();
        let result =
            cx.background_spawn(
                async move { running.run_scoped(|client, _| write(&client, &target)) },
            );
        self.error = None;
        self.write_task = Some(cx.spawn_in(window, async move |this, cx| {
            let result = result.await;
            _ = this.update_in(cx, |this, window, cx| {
                if scope.current(this) {
                    this.write_task = None;
                    match result {
                        Ok(document) => {
                            cx.emit(DashboardEvent::Toast(Toast::info(said(&document))));
                            this.close_document_dialog(window, cx);
                            this.document_written(&id, document, cx);
                        }
                        Err(error) => this.document_refused(&id, error, cx),
                    }
                }
            });
        }));
        cx.notify();
    }

    fn close_document_dialog(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.editor.take().is_some() {
            self.focus.focus(window, cx);
        }
    }

    /// Shows the document as the service returned it, in its tab and in what
    /// the section lists.
    fn document_written(&mut self, id: &str, document: CoreDocument, cx: &mut Context<Self>) {
        if let Some(tab) = self.documents.open.get_mut(id) {
            tab.older = None;
            tab.publish(Published::Record(Box::new(document)));
        }
        self.follow_text(id, cx);
        self.read_section(cx);
    }

    fn document_refused(&mut self, id: &str, error: DocumentWriteError, cx: &mut Context<Self>) {
        let message = match &error {
            DocumentWriteError::Conflict { .. } => {
                "The document changed meanwhile. Check what is new, then try again.".to_owned()
            }
            _ => error.to_string(),
        };
        if matches!(error, DocumentWriteError::ChildrenChoiceRequired(_)) {
            self.ask_about_pages();
        } else if self.editor.is_some() {
            self.error = Some(message.clone());
        }
        if let DocumentWriteError::Conflict { current } | DocumentWriteError::Archived { current } =
            error
            && let Some(tab) = self.documents.open.get_mut(id)
        {
            tab.publish(Published::Record(current));
            self.follow_text(id, cx);
        }
        if self.editor.is_none()
            && let Some(tab) = self.documents.open.get_mut(id)
        {
            tab.error = Some(message);
        }
        cx.notify();
    }
}
