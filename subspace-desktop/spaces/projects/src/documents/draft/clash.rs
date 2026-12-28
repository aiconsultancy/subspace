//! Other text that a draft has met, and the person's choice between the two.
//! Neither choice loses anything: text that is not published is set aside.

use std::sync::Arc;

use gpui_kit::{AppContext as _, Context, Entity};
use subspace_api_client::documents::{
    CoreDocument, DocumentDraft, DocumentDraftSession, DraftText, ServerDocumentDraft,
};

use super::{
    editor::DraftEditor,
    keeper::{DraftResult, replace_text},
};
use crate::documents::compare::view::{Comparison, Named};

pub(super) struct Clash {
    pub(super) other: Arc<Other>,
    pub(super) comparison: Entity<Comparison>,
}

pub(super) enum Other {
    /// A revision published since the one the draft is based on.
    Revision(Box<CoreDocument>),
    /// The draft as another device has saved it.
    Draft(Box<ServerDocumentDraft>),
}

/// What the notice says, and what its two choices are called.
pub(super) struct Question {
    pub(super) title: String,
    pub(super) message: String,
    pub(super) keep: &'static str,
    pub(super) take: String,
}

impl Clash {
    pub(super) fn new(other: Other, own: DraftText, cx: &mut Context<DraftEditor>) -> Self {
        let (theirs, ours) = match &other {
            Other::Revision(document) => (
                format!("revision {}", document.revision_number),
                "your draft",
            ),
            Other::Draft(_) => ("the other draft".to_owned(), "this draft"),
        };
        let theirs = named(&theirs, other.text());
        let ours = named(ours, own);
        Self {
            other: Arc::new(other),
            comparison: cx.new(|cx| Comparison::new(theirs, ours, cx).new_first()),
        }
    }
}

/// `name` in the middle of a sentence, such as `your draft`.
fn named(name: &str, text: DraftText) -> Named {
    let (first, rest) = name.split_at(1);
    Named {
        name: format!("{}{rest}", first.to_uppercase()).into(),
        mark: format!("Only in {name}").into(),
        title: text.title,
        content: text.content,
    }
}

impl Other {
    fn text(&self) -> DraftText {
        let (title, content) = match self {
            Self::Revision(document) => (&document.title, &document.content),
            Self::Draft(draft) => (&draft.title, &draft.content),
        };
        DraftText {
            title: title.clone(),
            content: content.clone(),
        }
    }

    pub(super) fn question(&self) -> Question {
        let (title, safe, keep, take) = match self {
            Self::Revision(document) => {
                let number = document.revision_number;
                let title = match &document.last_saved_by {
                    Some(person) => format!(
                        "{} published revision {number} while you were editing.",
                        person.display_name
                    ),
                    None => format!("Revision {number} was published while you were editing."),
                };
                let take = format!("Use revision {number}");
                (title, "Your draft is safe.", "Keep my edits", take)
            }
            Self::Draft(_) => (
                "This draft was also changed on another device.".into(),
                "Both texts are safe.",
                "Keep this draft",
                "Use the other draft".into(),
            ),
        };
        Question {
            title,
            message: format!(
                "{safe} Choose which text to go on with; you can still edit it before you publish."
            ),
            keep,
            take,
        }
    }

    /// Goes on with the draft's own text if `keep`, or else with this one.
    pub(super) fn settle(
        &self,
        keep: bool,
        session: &DocumentDraftSession,
        draft: &mut DocumentDraft,
    ) -> DraftResult<()> {
        let mut edit = draft.clone();
        if !keep {
            replace_text(&mut edit, self.text());
        }
        *draft = match self {
            Self::Revision(current) => session.rebase(&edit, current)?,
            Self::Draft(other) if keep => {
                edit.set_aside.push(self.text());
                session.keep_local(&edit, other)?
            }
            Self::Draft(other) => session.use_other(&edit, other)?,
        };
        Ok(())
    }
}
