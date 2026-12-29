//! Writes to a document itself, and what they leave on show.

use gpui_kit::{Context, Window};
use subspace_api_client::{
    Client, Error,
    documents::{CoreDocument, DocumentPage, DocumentWriteError},
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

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

impl From<&DocumentPage> for Target {
    fn from(page: &DocumentPage) -> Self {
        Self {
            id: page.id.clone(),
            version: page.version,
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
        if tab.requires_review() {
            return self.propose_restore(revision.id, cx);
        }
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
        self.error = None;
        self.write_task = Some(scope.spawn_in(
            move |client, _| write(&client, &target),
            move |this, result, window, cx| {
                this.write_task = None;
                match result {
                    Ok(document) => {
                        cx.emit(DashboardEvent::Toast(Toast::info(said(&document))));
                        this.reveal_moved(&document);
                        this.close_dialog(window, cx);
                        this.document_written(&id, document, cx);
                    }
                    Err(error) => this.document_refused(&id, error, window, cx),
                }
            },
            window,
            cx,
        ));
        cx.notify();
    }

    /// Shows the document as the service returned it, in its tab and in what
    /// the section lists.
    fn document_written(&mut self, id: &str, document: CoreDocument, cx: &mut Context<Self>) {
        if let Some(tab) = self.documents.open.get_mut(id) {
            tab.older = None;
            tab.show_write(Box::new(document));
        }
        self.follow_text(id, cx);
        self.reread_section(cx);
    }

    /// Reads what the section lists again. A read of it that is running may
    /// bring what there was before the write.
    pub(super) fn reread_section(&mut self, cx: &mut Context<Self>) {
        self.documents.task = None;
        self.read_favourites(cx);
        self.read_section(cx);
    }

    fn document_refused(
        &mut self,
        id: &str,
        error: DocumentWriteError,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mut message = match &error {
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
            if let Some(reason) = self.move_changed(&current, window, cx) {
                message = reason.to_owned();
            }
            if let Some(tab) = self.documents.open.get_mut(id) {
                tab.show_write(current);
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
        // The list is behind too: it offered what the service does not do.
        if self.shows_documents_list() {
            self.reread_section(cx);
        }
        if out_of_reach {
            self.reread_document(id.to_owned(), in_document, cx);
        } else if let (Some(message), Some(tab)) = (in_document, self.documents.open.get_mut(id)) {
            tab.error = Some(message);
        }
        cx.notify();
    }
}
