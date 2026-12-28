//! An open document: its text in the pane, and its properties.

use chrono::Local;
use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    Styled as _, TestSupportExt as _,
};
use subspace_framework::dashboard::{Tokens, feedback, rich, row_menu::MenuChat};

use super::{Documents, OpenDocument, linked::type_label};
use crate::{
    Projects,
    view::{failure, heading, page_facts},
};

/// The document's type, revision and last edit, less what no read has said.
pub(crate) fn properties(
    documents: &Documents,
    document: &OpenDocument,
) -> Vec<(&'static str, String)> {
    let edited = documents
        .edited(document)
        .map(|date| date.with_timezone(&Local).format("%-d %b %Y").to_string());
    [
        ("Type", type_label(&document.row)),
        ("Revision", Some(document.revision().to_string())),
        ("Updated", edited),
    ]
    .into_iter()
    .filter_map(|(label, value)| Some((label, value?)))
    .collect()
}

/// The document's title and text, with its properties while the inspector
/// does not show them.
pub(crate) fn render(
    this: &Projects,
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let page = v_flex()
        .id("project-document")
        .test_support()
        .min_w_0()
        .gap_4()
        .child(heading(document.title().to_owned(), tokens))
        .children(
            (!this.shown_docks(cx).inspector)
                .then(|| page_facts(properties(&this.documents, document), tokens)),
        )
        .children(
            document
                .error
                .as_ref()
                .map(|error| failure(error, tokens, cx)),
        );
    let body = match &document.content {
        Some(content) => rich::rich_text(
            format!("project-document-content:{}", document.row.id),
            rich::Format::Markdown,
            &content.content,
        )
        .chat(MenuChat::Off)
        .into_any_element(),
        None if document.error.is_some() => return page.into_any_element(),
        None => feedback::loading_line(tokens, "project-document-loading", "Loading document…")
            .into_any_element(),
    };
    page.child(body).into_any_element()
}
