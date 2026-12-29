//! A document's row, wherever the Space lists it.

use chrono::Local;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::{AnyElement, Context, Div, IntoElement as _, ParentElement as _, Styled as _, div};
use subspace_api_client::documents::{DocumentType, ProjectDocument};
use subspace_framework::dashboard::{Tokens, action::row_button, icon_button::IconButton};
use subspace_framework::lucide::IconName;

use super::view::button;
use crate::Projects;

/// Its document type, and whether new documents can still take that type.
pub(super) fn type_label(kind: Option<&DocumentType>) -> Option<String> {
    let kind = kind?;
    Some(if kind.is_active {
        kind.name.clone()
    } else {
        format!("{} · Retired", kind.name)
    })
}

pub(crate) fn open_row(
    list: &'static str,
    item: &ProjectDocument,
    busy: bool,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let button = open_button(list, item, tokens, cx);
    button.disabled(busy).into_any_element()
}

/// Opens the document. `list` keeps the ids of two lists' rows apart. The
/// last edit shows where the list's read supplies it.
pub(super) fn open_button(
    list: &'static str,
    item: &ProjectDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> IconButton {
    let edited = item.last_edited_at.map(|date| {
        let date = date.with_timezone(&Local).format("%-d %b · %H:%M");
        div()
            .flex_shrink_0()
            .text_sm()
            .text_color(tokens.muted)
            .child(date.to_string())
    });
    let document = item.clone();
    document_button(
        format!("{list}:{}", item.id),
        (&item.title, about(item)),
        edited,
        tokens,
    )
    .on_click(cx.listener(move |this, _, _, cx| {
        this.open_project_document(document.clone(), cx);
    }))
}

/// The button that opens a document: its glyph and summary, then `end`.
pub(super) fn document_button(
    id: String,
    (title, about): (&str, String),
    end: Option<Div>,
    tokens: &Tokens,
) -> IconButton {
    let body = h_flex()
        .flex_1()
        .min_w_0()
        .gap_2()
        .child(Icon::from(IconName::FileText).small())
        .child(summary(title, about, tokens))
        .children(end);
    row_button(id, title.to_owned(), body).h_auto().py_1()
}

/// A document that can be attached to the project.
pub(super) fn attach_row(
    item: &ProjectDocument,
    busy: bool,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let id = item.id.clone();
    let label = if item.already_referenced {
        "Already attached"
    } else {
        "Attach"
    };
    let attach = button(format!("project-attach:{id}"), label)
        .disabled(busy || item.already_referenced)
        .on_click(cx.listener(move |this, _, _, cx| this.attach_project_document(id.clone(), cx)));
    h_flex()
        .min_w_0()
        .gap_2()
        .child(summary(&item.title, about(item), tokens))
        .child(attach)
        .into_any_element()
}

/// Its type and revision, and whether it is archived.
fn about(item: &ProjectDocument) -> String {
    let about = [
        type_label(item.document_type.as_ref()),
        Some(format!("Revision {}", item.revision_number)),
        item.archived_at.is_some().then(|| "Archived".to_owned()),
    ];
    let about: Vec<_> = about.into_iter().flatten().collect();
    about.join(" · ")
}

/// A document's title over what it is, each cut to the row's width.
fn summary(title: &str, about: String, tokens: &Tokens) -> Div {
    v_flex()
        .flex_1()
        .min_w_0()
        .child(div().truncate().child(title.to_owned()))
        .child(
            div()
                .truncate()
                .text_sm()
                .text_color(tokens.muted)
                .child(about),
        )
}
