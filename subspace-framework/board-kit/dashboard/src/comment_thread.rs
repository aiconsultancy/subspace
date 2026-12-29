//! A comment in a discussion: a byline with the author, the time and
//! whether it was edited, then its body and whatever the owner adds, such
//! as actions. A deleted comment leaves a tombstone so its replies keep
//! their place. A reply sits under a hairline rule, a little below the one
//! before it.
//!
//! Build a [`CommentRow`] for each comment from what it shows, its
//! [`CommentFacts`], and put the replies under their root with [`thread`].
//! [`DeleteQuestion`] asks under a comment before it is deleted.
//! Element IDs start with the owner's scope, so
//! `scope-comment:<id>`, `scope-tombstone:<id>`, `scope-author:<id>`,
//! `scope-time:<id>` and `scope-notes:<id>` are unique on the page.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, Div, FontWeight, InteractiveElement as _, ParentElement as _, SharedString,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};

use crate::Tokens;
use crate::rich;
use crate::row_menu::MenuChat;

mod delete;
pub use delete::DeleteQuestion;

/// What a deleted comment shows in its place.
pub const TOMBSTONE: &str = "Comment deleted";

/// What a row shows about its comment. Set what the comment has and leave
/// the rest at its default.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommentFacts {
    /// The name in the byline.
    pub author: SharedString,
    /// The muted text after the author, such as when it was written.
    pub notes: String,
    /// Adds "Edited" to the notes.
    pub edited: bool,
    /// Shows the tombstone in place of the byline and body.
    pub deleted: bool,
    /// Draws the row under the hairline rule, as a reply.
    pub nested: bool,
    /// Whether the byline's text menu offers the chat.
    pub chat: MenuChat,
    /// What assistive technology reads for the comment.
    pub spoken: Option<SharedString>,
}

/// One comment: its facts, then what the owner puts above and below it.
/// [`CommentRow::render`] draws it.
pub struct CommentRow {
    scope: SharedString,
    id: SharedString,
    facts: CommentFacts,
    lead: Vec<AnyElement>,
    content: Vec<AnyElement>,
}

impl CommentRow {
    /// The comment `id`, its element IDs starting with `scope`.
    pub fn new(
        scope: impl Into<SharedString>,
        id: impl Into<SharedString>,
        facts: CommentFacts,
    ) -> Self {
        Self {
            scope: scope.into(),
            id: id.into(),
            facts,
            lead: Vec::new(),
            content: Vec::new(),
        }
    }

    /// Something above the comment in its row, such as where it was posted.
    pub fn lead(mut self, element: impl gpui_kit::IntoElement) -> Self {
        self.lead.push(element.into_any_element());
        self
    }

    /// The body or what follows it, in order. A deleted comment shows
    /// these after its tombstone.
    pub fn child(mut self, element: impl gpui_kit::IntoElement) -> Self {
        self.content.push(element.into_any_element());
        self
    }

    /// [`Self::child`] for each element.
    pub fn children(mut self, elements: impl IntoIterator<Item = AnyElement>) -> Self {
        self.content.extend(elements);
        self
    }

    pub fn render(self, tokens: &Tokens) -> Div {
        let byline = (!self.facts.deleted).then(|| byline(&self, tokens));
        let Self {
            scope,
            id,
            facts,
            lead,
            content,
        } = self;
        let spoken = facts.spoken;
        let row = v_flex().gap_2().min_w_0();
        let row = if facts.nested {
            nested(row, tokens)
        } else {
            row
        }
        .children(lead);
        let Some(byline) = byline else {
            let tombstone = div()
                .id(SharedString::from(format!("{scope}-tombstone:{id}")))
                .test_support()
                .text_color(tokens.muted)
                .when_some(spoken, |tombstone, spoken| tombstone.aria_label(spoken))
                .child(TOMBSTONE);
            return row.child(tombstone).children(content);
        };
        row.child(
            v_flex()
                .id(SharedString::from(format!("{scope}-comment:{id}")))
                .test_support()
                .when_some(spoken, |column, spoken| column.aria_label(spoken))
                .min_w_0()
                .gap_2()
                .child(byline)
                .children(content),
        )
    }
}

/// The byline's muted text: the owner's notes, then "Edited" when it was.
fn byline_notes(notes: &str, edited: bool) -> String {
    match (notes.is_empty(), edited) {
        (_, false) => notes.to_owned(),
        (true, true) => "Edited".to_owned(),
        (false, true) => format!("{notes} · Edited"),
    }
}

fn byline(row: &CommentRow, tokens: &Tokens) -> Div {
    let (scope, id, facts) = (&row.scope, &row.id, &row.facts);
    let notes = byline_notes(&facts.notes, facts.edited);
    h_flex()
        .items_baseline()
        .flex_wrap()
        .gap_2()
        .child(
            div()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(tokens.fg_strong)
                .child(rich::plain_text_with(
                    SharedString::from(format!("{scope}-author:{id}")),
                    &facts.author,
                    facts.chat,
                )),
        )
        .child(
            div()
                .id(SharedString::from(format!("{scope}-time:{id}")))
                .test_support()
                .text_sm()
                .text_color(tokens.muted)
                .child(rich::plain_text_with(
                    SharedString::from(format!("{scope}-notes:{id}")),
                    &notes,
                    facts.chat,
                )),
        )
}

/// `row` under the hairline rule that marks a thread's replies.
pub fn nested(row: Div, tokens: &Tokens) -> Div {
    row.pl_4().border_l_1().border_color(tokens.hair)
}

/// `root` with `replies` under it, each a little below the one before.
pub fn thread(root: Div, replies: impl IntoIterator<Item = Div>) -> Div {
    root.children(replies.into_iter().map(|reply| reply.mt_2()))
}

#[cfg(test)]
mod tests;
