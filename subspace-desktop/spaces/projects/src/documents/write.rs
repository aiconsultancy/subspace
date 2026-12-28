//! Writes to the open document itself, and what they leave on show.

use gpui_kit::{AppContext as _, Context, Window};
use subspace_api_client::{
    Client, Error,
    documents::{CoreDocument, DocumentWriteError},
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use super::published::Published;
use crate::{Projects, requests::ProjectScope};

/// A document as the person saw it when they chose to change it. The write is
/// refused if it has changed since.
#[derive(Clone)]
pub(super) struct Target {
    pub(super) id: String,
    pub(super) version: u32,
}

impl From<&CoreDocument> for Target {
    fn from(document: &CoreDocument) -> Self {
        Self {
            id: document.id.clone(),
            version: document.version,
        }
    }
}

/// Whether the service will not let the person at the document, or no longer
/// has it.
fn is_out_of_reach(error: &DocumentWriteError) -> bool {
    match error {
        DocumentWriteError::Read(error) => matches!(error, Error::Forbidden | Error::NotFound),
        DocumentWriteError::Refused(refusal) => matches!(refusal.status.as_u16(), 403 | 404),
        _ => false,
    }
}

// qual:allow(coupling, oi) reason: "The Space binds a write to its account, project and document tab, and holds every move while it runs."
impl Projects {
    pub(super) fn restore_revision(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.active() else {
            return;
        };
        let (Some(document), Some(older)) = (tab.record(), &tab.older) else {
            return;
        };
        let revision = older.revision.clone();
        self.write_document(
            document.into(),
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
    pub(super) fn write_document(
        &mut self,
        target: Target,
        write: impl FnOnce(&Client, &Target) -> Result<CoreDocument, DocumentWriteError>
        + Send
        + 'static,
        said: impl FnOnce(&CoreDocument) -> String + 'static,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (None, Some(scope)) = (&self.write_task, ProjectScope::selected(self)) else {
            return;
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
                            this.close_dialog(window, cx);
                            this.document_written(&id, document, cx);
                        }
                        Err(error) => this.document_refused(&id, error, cx),
                    }
                }
            });
        }));
        cx.notify();
    }

    /// Shows the document as the service returned it, in its tab and in what
    /// the section lists.
    fn document_written(&mut self, id: &str, document: CoreDocument, cx: &mut Context<Self>) {
        if let Some(tab) = self.documents.open.get_mut(id) {
            tab.older = None;
            tab.publish(Published::from_record(Box::new(document)));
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
        let out_of_reach = is_out_of_reach(&error);
        let asks = matches!(error, DocumentWriteError::ChildrenChoiceRequired(_));
        if let DocumentWriteError::Conflict { current } | DocumentWriteError::Archived { current } =
            error
        {
            self.archive_changed(&current);
            if let Some(tab) = self.documents.open.get_mut(id) {
                tab.publish(Published::from_record(current));
            }
            self.follow_text(id, cx);
        }
        let in_document = match &self.editor {
            Some(_) if asks => {
                self.ask_about_pages();
                None
            }
            Some(_) => {
                self.error = Some(message);
                None
            }
            None if self.documents.open.shows(id) => Some(message),
            // Back has left the document, where it would not be seen.
            None => {
                cx.emit(DashboardEvent::Toast(Toast::error(message)));
                None
            }
        };
        if out_of_reach {
            self.reread_document(id.to_owned(), in_document, cx);
        } else if let (Some(message), Some(tab)) = (in_document, self.documents.open.get_mut(id)) {
            tab.error = Some(message);
        }
        cx.notify();
    }
}
