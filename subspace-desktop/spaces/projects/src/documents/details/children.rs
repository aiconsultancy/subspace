//! Where a page is in its tree: the pages above it, over its title, and the
//! pages below it, under its text.

use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, Div, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Styled as _, TestSupportExt as _,
};
use subspace_api_client::{
    collect_pages,
    documents::{CoreDocument, DocumentHomeKind, DocumentHomeRef, DocumentPage},
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    icon_button::IconButton,
};
use subspace_framework::lucide::IconName;

use super::view::shown;
use crate::search::Home;
use crate::{
    Projects,
    documents::{OpenDocument, form::Parent, open_row, pages::LEVELS},
    view::section,
};

pub(super) type Children = Vec<DocumentPage>;

// qual:allow(coupling, oi) reason: "The Space binds the read of the pages below a document to its account, project and tab."
impl Projects {
    pub(super) fn read_children(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        let known = tab.details.nested();
        let Some(home) = tab.record().and_then(|record| record.home.clone()) else {
            return;
        };
        let document = id.to_owned();
        self.read_listing(
            id,
            |details| &mut details.children,
            move |client, document| {
                match client.supports_document_nesting() {
                    Ok(true) => {}
                    Err(error) if known => return Err(error),
                    _ => return Err(subspace_api_client::Error::Unsupported),
                }
                let home = match home.kind {
                    DocumentHomeKind::Project => DocumentHomeRef::Project(&home.id),
                    DocumentHomeKind::Initiative => DocumentHomeRef::Initiative(&home.id),
                    _ => return Err(subspace_api_client::Error::Unsupported),
                };
                collect_pages(|page| client.document_pages(home, Some(document), page))
            },
            move |this, result, _| {
                if let Some(tab) = this.documents.open.get_mut(&document) {
                    tab.details.children.finish(result, |_, pages| pages);
                }
            },
            cx,
        );
    }

    fn child_home(&self, document: &CoreDocument, cx: &Context<Self>) -> Option<Home> {
        if document.archived_at.is_some() {
            return None;
        }
        let home = document.home.as_ref()?;
        match home.kind {
            DocumentHomeKind::Project => self
                .known_home(home)?
                .can_manage_settings()
                .then(|| Home::Project(home.id.clone())),
            DocumentHomeKind::Initiative => self
                .initiatives
                .read(cx)
                .memberships()
                .iter()
                .find(|item| item.id == home.id)?
                .access
                .as_ref()?
                .can_manage_documents()
                .then(|| Home::Initiative(home.id.clone())),
            _ => None,
        }
    }
}

/// The pages above the document, each a way to it.
pub(in crate::documents) fn path(
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<Div> {
    document.details.children.value.as_ref()?;
    let above = &document.record()?.path;
    if above.is_empty() {
        return None;
    }
    Some(
        h_flex()
            .flex_wrap()
            .gap_1()
            .text_color(tokens.muted)
            .children(above.iter().flat_map(|page| {
                let row = page.clone();
                let open = action_button(
                    format!("document-path:{}", page.id),
                    Intent::Quiet,
                    None,
                    page.title.clone(),
                )
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.open_project_document((&row).into(), cx);
                }));
                let chevron = Icon::from(IconName::ChevronRight).xsmall();
                [open.into_any_element(), chevron.into_any_element()]
            })),
    )
}

/// The pages below the document, and the way to add one.
pub(in crate::documents) fn below(
    this: &Projects,
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<AnyElement> {
    let record = document.record()?;
    let children = &document.details.children;
    if children.value.is_none() && children.error.is_none() {
        return None;
    }
    let note = shown(children, "document-children-note", tokens)?;
    let pages = children.value.as_deref().unwrap_or_default();
    let served = children.value.is_some();
    let add = this
        .child_home(record, cx)
        .filter(|_| served)
        .map(|home| new_page(this, record, home, cx));
    if pages.is_empty() && note.is_none() {
        // Only the way to add one shows until there is one.
        return add.map(|add| h_flex().child(add).into_any_element());
    }
    let rows = pages.iter().map(|page| {
        let page = page.clone().into();
        open_row("project-child-page", &page, false, tokens, cx)
    });
    let body = v_flex()
        .gap_2()
        .items_start()
        .children(rows)
        .children(note)
        .children(add);
    let below = section("Child pages", body.into_any_element(), tokens);
    Some(
        below
            .id("document-children")
            .test_support()
            .into_any_element(),
    )
}

fn new_page(
    this: &Projects,
    record: &CoreDocument,
    home: Home,
    cx: &Context<Projects>,
) -> IconButton {
    let parent = Parent {
        home,
        id: record.id.clone(),
        title: record.title.clone(),
    };
    let deepest = record.path.len() + 1 >= LEVELS;
    let button = action_button(
        "document-new-child",
        Intent::Neutral,
        Some(IconName::Plus),
        "New child page",
    )
    .disabled(deepest || this.editing_held() || this.documents.busy())
    .on_click(cx.listener(move |this, _, window, cx| {
        this.new_child_page(parent.clone(), window, cx);
    }));
    if deepest {
        button.tooltip("Five levels is the most")
    } else {
        button
    }
}
