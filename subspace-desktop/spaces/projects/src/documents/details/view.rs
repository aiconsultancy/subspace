//! An open document's lists, in the inspector or, while that does not show,
//! under the text.

mod uses;

use chrono::{DateTime, Datelike as _, Local, Utc};
use gpui_kit::component::{Disableable as _, h_flex};
use gpui_kit::{
    AnyElement, Context, Div, IntoElement, ParentElement as _, Styled as _, TestSupportExt as _,
    div,
};
use subspace_api_client::documents::DocumentRevisionSummary;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button, row_button},
    feedback,
    icon_button::IconButton,
    truncated, workspace,
};

use super::Listing;
use crate::{
    Projects,
    documents::{OpenDocument, history},
};

/// Where the document is used, then its revisions. A list the service does
/// not have is left out.
pub(crate) fn sections(
    this: &Projects,
    document: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Vec<AnyElement> {
    let details = &document.details;
    let id = &document.row.id;
    let mut sections = Vec::new();
    if let Some(note) = shown(&details.uses, "document-uses-note", tokens) {
        let rows = details.uses.value.as_ref();
        sections.push(
            workspace::section("Used in", cx)
                .test_support()
                .children(
                    rows.map(|value| uses::rows(this, id, value, tokens, cx))
                        .into_iter()
                        .flatten(),
                )
                .children(note)
                .into_any_element(),
        );
    }
    if let Some(note) = shown(&details.revisions, "document-revisions-note", tokens) {
        let page = details.revisions.value.as_ref();
        let rows = page.into_iter().flat_map(|page| &page.items);
        let drafting = document.shown_draft().is_some();
        let on_show = match &document.older {
            Some(older) => older.revision.number,
            None => document.revision(),
        };
        let more = page.filter(|page| page.next_cursor.is_some()).map(|_| {
            let id = id.clone();
            show_more("document-revisions-more")
                .disabled(details.revisions.task.is_some())
                .on_click(cx.listener(move |this, _, _, cx| this.read_revisions(&id, true, cx)))
        });
        sections.push(
            workspace::section("Revisions", cx)
                .test_support()
                .children(
                    // A draft covers the latest text, and is no revision.
                    rows.map(|revision| {
                        let on_show = revision.number == on_show;
                        revision_row(revision, on_show && !drafting, tokens, cx)
                            .disabled(on_show && drafting)
                    }),
                )
                .children(more)
                .children(note)
                .into_any_element(),
        );
    }
    sections
}

/// `None` for a list that is not there at all. Otherwise what to say under
/// it, if anything: that it is being read, or why it could not be.
pub(super) fn shown<T>(
    listing: &Listing<T>,
    id: &'static str,
    tokens: &Tokens,
) -> Option<Option<Div>> {
    let note = match (&listing.value, &listing.error) {
        (_, Some(error)) => Some(error.clone()),
        (None, None) if listing.task.is_some() => Some("Loading…".to_owned()),
        (None, None) => return None,
        (Some(_), None) => None,
    };
    Some(note.map(|note| feedback::empty_line(tokens, id, note)))
}

fn revision_row(
    revision: &DocumentRevisionSummary,
    on_show: bool,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> IconButton {
    let number = revision.number;
    let person = revision.saved_by.as_ref();
    let name = person.map_or_else(String::new, |person| person.display_name.clone());
    let content = h_flex()
        .w_full()
        .min_w_0()
        .gap_2()
        .child(div().flex_shrink_0().child(format!("Revision {number}")))
        .child(
            div()
                .flex_1()
                .min_w_0()
                .text_color(tokens.muted)
                .child(truncated::text(
                    format!("document-revision-by:{number}"),
                    name,
                )),
        )
        .child(
            div()
                .flex_shrink_0()
                .text_color(tokens.muted)
                .child(short_day(revision.saved_at)),
        );
    let label = format!(
        "Revision {number}, {}",
        history::saved(person, revision.saved_at)
    );
    let revision = revision.clone();
    row_button(format!("document-revision:{number}"), label, content)
        .latched(on_show)
        .on_click(cx.listener(move |this, _, _, cx| this.open_revision(revision.clone(), cx)))
}

/// `18 Dec`, with its year unless that is this one.
fn short_day(at: DateTime<Utc>) -> String {
    let at = at.with_timezone(&Local);
    let this_year = at.year() == Local::now().year();
    let format = if this_year { "%-d %b" } else { "%-d %b %Y" };
    at.format(format).to_string()
}

fn show_more(id: &'static str) -> IconButton {
    action_button(id, Intent::Quiet, None, "Show more")
}
