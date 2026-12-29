//! An open document: its text in the pane, and what the inspector says of it.

use chrono::{DateTime, Local, Utc};
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement, ParentElement as _, SharedString,
    Styled as _, TestSupportExt as _,
};
use subspace_api_client::documents::CoreDocument;
use subspace_framework::dashboard::{
    Tokens,
    feedback::{self, Words},
    icon_button::IconButton,
    row_menu::MenuChat,
    workspace,
};

/// The inspector's sections after the properties.
pub(crate) use super::details::view::sections;
use super::{
    OpenDocument, archive, comments, details::children, draft, follow, history, row::type_label,
};
use crate::{
    Projects,
    view::{failure, heading, page_facts},
};

const TYPE: &str = "Type";

fn kind(document: &OpenDocument) -> Option<String> {
    let record = document.record();
    type_label(match record {
        Some(record) => record.document_type.as_ref(),
        None => document.row.document_type.as_ref(),
    })
}

/// The document's home and last save. A service that says less gives its
/// revision, and its last edit once a read has said.
fn properties(this: &Projects, document: &OpenDocument) -> Vec<(&'static str, String)> {
    let facts = match document.record() {
        Some(record) => record_facts(this, record),
        None => vec![
            // A page above another is known by its title until it is read.
            (
                "Revision",
                Some(document.revision())
                    .filter(|at| *at > 0)
                    .map(|at| at.to_string()),
            ),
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
        ("Home", this.home_label(record)),
        ("Updated", Some(updated)),
        ("Archived", record.archived_at.map(day)),
    ]
}

pub(super) fn day(at: DateTime<Utc>) -> String {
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

/// The inspector's action, pinned under its body.
pub(crate) fn footer(
    this: &Projects,
    document: &OpenDocument,
    cx: &Context<Projects>,
) -> Option<IconButton> {
    archive::button(this, document.record()?, cx)
}

/// The facts in the inspector, with the type to pick while a draft shows.
pub(crate) fn facts(
    this: &Projects,
    document: &OpenDocument,
    cx: &mut Context<Projects>,
) -> Vec<AnyElement> {
    let kind = draft::type_picker(this, document, cx)
        .or_else(|| kind(document).map(IntoElement::into_any_element));
    let properties = properties(this, document).into_iter();
    kind.map(|kind| (TYPE, kind))
        .into_iter()
        .chain(properties.map(|(label, value)| (label, value.into_any_element())))
        .map(|(label, value)| {
            let fact = workspace::fact(label, value, cx).test_support();
            fact.into_any_element()
        })
        .collect()
}

/// The document's title and text, its draft, or the older revision on show.
/// What the inspector would say is in the page while the inspector does not
/// show: above the text to read, and under the draft to edit.
pub(crate) fn render(
    this: &Projects,
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &mut Context<Projects>,
) -> AnyElement {
    if let Some(form) = super::view::form(this, tokens, cx) {
        return form;
    }
    let page = v_flex()
        .id("project-document")
        .test_support()
        .min_w_0()
        .gap_4();
    let error = document.error.as_ref();
    let error = error.map(|error| failure(error, tokens, cx));
    let alone = !this.shown_docks(cx).inspector;
    let page = if let Some(draft) = document.draft_view() {
        page.children(error)
            .children(draft::home_notice(this, document, tokens, cx))
            .children(super::review::render(this, document, tokens, cx))
            .child(draft)
            .children(alone.then(|| v_flex().gap_2().children(facts(this, document, cx))))
    } else {
        let older = document.older.as_ref();
        let title = (older.is_none() && !document.review.comparing())
            .then(|| heading(document.title().to_owned(), tokens));
        let path = older
            .is_none()
            .then(|| children::path(document, tokens, cx));
        let page = page
            .children(path.flatten())
            .children(title)
            .children(alone.then(|| {
                let kind = kind(document).map(|kind| (TYPE, kind));
                let facts = kind.into_iter().chain(properties(this, document));
                page_facts(facts, tokens)
            }))
            .children(error);
        match older {
            Some(older) => page.child(history::render(this, document, older, tokens, cx)),
            None => page
                .children(super::review::render(this, document, tokens, cx))
                .children(draft::offer(document, tokens, cx))
                .children(
                    (!document.review.comparing())
                        .then(|| text(document, tokens, cx))
                        .flatten(),
                )
                .children(children::below(this, document, tokens, cx)),
        }
    };
    if !alone {
        return page.into_any_element();
    }
    page.children(comments::in_page(document, cx))
        .children(sections(this, document, tokens, cx))
        .children(follow::control(document, tokens, cx))
        .children(footer(this, document, cx).map(|button| h_flex().child(button)))
        .into_any_element()
}

/// Nothing if it could not be read, which the error above it says.
fn text(document: &OpenDocument, tokens: &Tokens, cx: &Context<Projects>) -> Option<AnyElement> {
    match &document.content {
        Some(content) => {
            let id = format!("project-document-content:{}", document.row.id);
            let text = content.draw(id, cx);
            let text = match comments::passages(document, cx) {
                Some(passages) => text.passages(passages),
                None => text,
            };
            Some(
                gpui_kit::div()
                    .id("published-document-text")
                    .test_support()
                    .w_full()
                    .child(text)
                    .into_any_element(),
            )
        }
        None if document.error.is_some() => None,
        None => Some(
            feedback::loading_line(tokens, "project-document-loading", "Loading document…")
                .into_any_element(),
        ),
    }
}
