//! Markdown made ready for drawing once, not again with every frame. A
//! document can be 200,000 characters long.

use std::{cell::OnceCell, fmt::Display};

use subspace_framework::dashboard::{
    rich::{self, PreparedMarkdown, RichText},
    row_menu::MenuChat,
};

#[derive(Default)]
pub(super) struct Prepared(OnceCell<PreparedMarkdown>);

impl Prepared {
    /// The rich text of `source`, which has to be the same with every call.
    pub(super) fn draw(&self, id: impl Display, source: impl FnOnce() -> String) -> RichText {
        let prepared = self
            .0
            .get_or_init(|| rich::prepare_markdown_safe(&source()));
        rich::rich_text_prevalidated(id.to_string(), prepared.clone()).chat(MenuChat::Off)
    }
}
