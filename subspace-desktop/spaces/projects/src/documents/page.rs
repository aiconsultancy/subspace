//! An open document: its text in the pane, and what the inspector says of it.

use chrono::{DateTime, Local, Utc};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _,
};
use subspace_api_client::documents::CoreDocument;
use subspace_framework::dashboard::{
    Tokens,
    feedback::{self, Words},
    icon_button::IconButton,
    row_menu::MenuChat,
    workspace,
};

use super::{OpenDocument, archive, details, history, row::type_label};
use crate::{
    Projects,
    view::{failure, heading, page_facts},
};

/// The document's type, home and last save. A service that says less gives
/// its revision, and its last edit once a read has said.
pub(crate) fn properties(this: &Projects, document: &OpenDocument) -> Vec<(&'static str, String)> {
    let facts = match document.record() {
        Some(record) => record_facts(this, record),
        None => vec![
            ("Type", type_label(document.row.document_type.as_ref())),
            ("Revision", Some(document.revision().to_string())),
            ("Updated", this.documents.edited(document).map(day)),
        ],
    };
    facts
        .into_iter()
        .filter_map(|(label, value)| Some((label, value?)))
        .collect()
}

fn record_facts(this: &Projects, record: &CoreDocument) -> Vec<(&'static str, Option<String>)> {
    let saved = day(record.last_saved_at);
    let updated = match &record.last_saved_by {
        Some(person) => format!("{saved} by {}", person.display_name),
        None => saved,
    };
    vec![
        ("Type", type_label(record.document_type.as_ref())),
        ("Home", this.home_label(record)),
        ("Updated", Some(updated)),
        ("Archived", record.archived_at.map(day)),
    ]
}

fn day(at: DateTime<Utc>) -> String {
    at.with_timezone(&Local).format("%-d %b %Y").to_string()
}

/// What a notice over the text says. A document's text stays out of chat, and
/// so does this.
pub(super) fn words(title: impl Into<SharedString>, message: impl Into<SharedString>) -> Words {
    Words {
        chat: MenuChat::Off,
        ..Words::new(title, message)
    }
}

/// The inspector's sections after the properties.
pub(crate) fn sections(
    this: &Projects,
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Vec<AnyElement> {
    details::view::sections(this, document, tokens, cx)
}

/// The inspector's action, pinned under its body.
pub(crate) fn footer(
    this: &Projects,
    document: &OpenDocument,
    cx: &Context<Projects>,
) -> Option<IconButton> {
    archive::button(this, document.record()?, cx)
}

/// The properties in the inspector.
pub(crate) fn facts(
    this: &Projects,
    document: &OpenDocument,
    cx: &Context<Projects>,
) -> Vec<AnyElement> {
    properties(this, document)
        .into_iter()
        .map(|(label, value)| {
            let fact = workspace::fact(label, value, cx).test_support();
            fact.into_any_element()
        })
        .collect()
}

/// The document's title and text, or the older revision on show. What the
/// inspector would say is in the page while the inspector does not show.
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
        .gap_4();
    let error = document.error.as_ref();
    let error = error.map(|error| failure(error, tokens, cx));
    let alone = !this.shown_docks(cx).inspector;
    let page = if let Some(older) = &document.older {
        page.children(error)
            .child(history::render(this, document, older, tokens, cx))
    } else {
        page.child(heading(document.title().to_owned(), tokens))
            .children(alone.then(|| page_facts(properties(this, document), tokens)))
            .children(error)
            .children(text(document, tokens))
    };
    if !alone {
        return page.into_any_element();
    }
    page.children(sections(this, document, tokens, cx))
        .children(footer(this, document, cx).map(|button| h_flex().child(button)))
        .into_any_element()
}

/// Nothing if it could not be read, which the error above it says.
fn text(document: &OpenDocument, tokens: &Tokens) -> Option<AnyElement> {
    match &document.content {
        Some(content) => Some(
            document
                .text
                .draw(
                    format!("project-document-content:{}", document.row.id),
                    || content.content().to_owned(),
                )
                .into_any_element(),
        ),
        None if document.error.is_some() => None,
        None => Some(
            feedback::loading_line(tokens, "project-document-loading", "Loading document…")
                .into_any_element(),
        ),
    }
}
