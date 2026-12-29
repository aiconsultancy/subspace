//! Open Inbox and Markdown links in the project that keeps the document.

use gpui_kit::Context;
use subspace_api_client::documents::{CoreDocument, ProjectDocument, shared_document_id};
use subspace_framework::contracts::documents;
use subspace_framework::dashboard::{Dashboard as _, DashboardEvent, Toast, rich::RichText};

use crate::{Projects, requests::AccountScope};

pub(super) fn with_document_links(text: RichText, cx: &Context<Projects>) -> RichText {
    let owner = cx.weak_entity();
    text.claim_links(move |url, _, cx| {
        let Some(link) = shared_document_id(url).and_then(|id| documents::link(id, None)) else {
            return false;
        };
        let _ = owner.update(cx, |board, cx| board.open_link(&link, cx));
        true
    })
}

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

#[cfg(test)]
mod tests {
    use gpui_kit::{TestAppContext, point, px, test::TestWindowExt as _};
    use subspace_framework::dashboard::icon_button::IconButtonSize;

    use crate::documents::tests::{
        open_served,
        service::{DOCUMENT, Kind, Service, ServicePage},
    };
    use crate::view::tests::{Page, settle, wide};

    #[gpui_kit::test]
    fn clicking_a_markdown_link_opens_the_published_page_in_its_own_tab(cx: &mut TestAppContext) {
        const PAGE: &str = "00000000-0000-4000-8000-000000000004";
        let service = Service::start(Kind::Subspace);
        {
            let mut record = service.record();
            record.pages.push(ServicePage::new(PAGE, "Checklist", None));
            let text = format!("[Checklist](/documents/{PAGE}?view=page#build)");
            record.publish("Runbook", &text, "Ada Kim");
        }
        let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
        open_served(&board, view);
        view.update(|window, cx| {
            window.click_at("published-document-text", point(px(12.), px(8.)), cx);
        });
        settle(view);
        board.read_with(view, |board, _| {
            let tabs = &board.documents.open;
            assert!(tabs.iter().any(|tab| tab.row.id == DOCUMENT));
            let page = tabs.active().unwrap();
            assert_eq!(page.row.id, PAGE);
            assert!(page.shows_latest());
            assert_eq!(page.record().unwrap().content, "The text of Checklist.");
        });
    }
}
