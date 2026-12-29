//! Open an Inbox link in the project that keeps the document.

use gpui_kit::Context;
use subspace_api_client::documents::{CoreDocument, ProjectDocument};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use crate::{Projects, requests::AccountScope};

fn row(document: CoreDocument) -> ProjectDocument {
    ProjectDocument {
        id: document.id,
        title: document.title,
        revision_number: document.revision_number,
        archived_at: document.archived_at.map(|at| at.to_rfc3339()),
        document_type: document.document_type,
        last_edited_at: Some(document.last_saved_at),
        already_referenced: false,
        version: Some(document.version),
        home: document.home,
    }
}

// qual:allow(coupling, oi) reason: "The Space follows an Inbox link across accounts, project selection and the document reader."
impl Projects {
    pub(crate) fn open_linked_document(
        &mut self,
        row: ProjectDocument,
        comment: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.open_project_document(row, cx);
        if let Some(tab) = self.documents.open.active_mut() {
            if tab.older.take().is_some() {
                tab.show_from_top();
            }
            tab.linked_comment = comment;
            self.documents.inspector = super::comments::InspectorPage::Comments;
        }
    }

    pub(crate) fn read_document_link(
        &mut self,
        id: String,
        comment: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.search_destination = None;
        self.document_link = Some(AccountScope::of(self).spawn(
            move |client| {
                let document = client.read_core_document(&id)?;
                let references = if document.home.is_none() {
                    super::details::linked_projects(client, &id)?
                } else {
                    Default::default()
                };
                Ok::<_, subspace_api_client::Error>((document, references))
            },
            move |this, result, cx| {
                this.document_link = None;
                match result {
                    Ok((document, references))
                        if document.home.is_some() || !references.is_empty() =>
                    {
                        this.open_at_home(row(document), references, comment, cx);
                    }
                    Ok(_) => cx.emit(DashboardEvent::Toast(Toast::info(
                        "Couldn’t find a project for this document.",
                    ))),
                    Err(error) => cx.emit(DashboardEvent::Toast(Toast::info(format!(
                        "Couldn’t open the document. {error}"
                    )))),
                }
                cx.notify();
            },
            cx,
        ));
    }
}
