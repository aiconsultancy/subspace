//! An older revision of a document, on show in its tab in place of the latest,
//! with what has changed since marked in it.

use std::cmp::Ordering;

use chrono::{DateTime, Utc};
use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{
    AnyElement, AppContext as _, Context, Div, Entity, IntoElement as _, ParentElement as _,
    Styled as _, Task,
};
use subspace_api_client::{
    Error,
    documents::{DocumentPerson, DocumentRevision, DocumentRevisionSummary},
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback::{self, NoticeKind},
};
use subspace_framework::lucide::IconName;

use super::{
    OpenDocument,
    compare::view::{Comparison, Named},
    page::{day, words},
    published::Published,
};
use crate::{Projects, requests::ProjectScope, view::failure};

pub(super) struct Older {
    pub(super) revision: DocumentRevisionSummary,
    text: Text,
}

enum Text {
    Reading {
        _read: Task<()>,
    },
    Failed(String),
    Read {
        text: Box<DocumentRevision>,
        /// The revision it is compared with.
        latest: u32,
        comparison: Entity<Comparison>,
    },
}

impl Older {
    pub(super) fn reading(&self) -> bool {
        matches!(self.text, Text::Reading { .. })
    }
}

impl Text {
    fn read(text: Box<DocumentRevision>, latest: &Published, cx: &mut Context<Projects>) -> Self {
        let old = version(text.summary.number, &text.title, &text.content);
        let new = version(latest.revision(), latest.title(), latest.content());
        Self::Read {
            text,
            latest: latest.revision(),
            comparison: cx.new(|cx| Comparison::new(old, new, cx)),
        }
    }
}

fn version(number: u32, title: &str, content: &str) -> Named {
    let name = format!("Revision {number}");
    Named {
        name: name.clone().into(),
        mark: name.into(),
        title: title.to_owned(),
        content: content.to_owned(),
    }
}

/// `by Ada Kim on 9 Dec 2026`, or the day alone if nobody is named.
pub(super) fn saved(by: Option<&DocumentPerson>, at: DateTime<Utc>) -> String {
    match by {
        Some(person) => format!("by {} on {}", person.display_name, day(at)),
        None => day(at),
    }
}

// qual:allow(coupling, oi) reason: "The Space binds a revision's read to its account, project and document tab."
impl Projects {
    /// Shows a revision of the open document. The latest is the document
    /// itself, which is read again if someone published it since.
    pub(super) fn open_revision(
        &mut self,
        revision: DocumentRevisionSummary,
        cx: &mut Context<Self>,
    ) {
        let Some(tab) = self.documents.open.active_mut() else {
            return;
        };
        tab.show_from_top();
        let id = tab.row.id.clone();
        match revision.number.cmp(&tab.revision()) {
            Ordering::Less => self.read_revision(id, revision, cx),
            Ordering::Equal => tab.older = None,
            Ordering::Greater => {
                tab.older = None;
                self.reread_document(id, None, cx);
            }
        }
        cx.notify();
    }

    fn read_revision(
        &mut self,
        id: String,
        revision: DocumentRevisionSummary,
        cx: &mut Context<Self>,
    ) {
        let (Some(scope), Some(tab)) = (
            ProjectScope::selected(self),
            self.documents.open.get_mut(&id),
        ) else {
            return;
        };
        let document = id.clone();
        let wanted = revision.id.clone();
        let read = scope.spawn(
            move |client, _| client.read_document_revision(&document, &wanted),
            move |this, result, cx| this.finish_revision(&id, result, cx),
            cx,
        );
        tab.older = Some(Older {
            revision,
            text: Text::Reading { _read: read },
        });
    }

    fn finish_revision(
        &mut self,
        id: &str,
        result: Result<DocumentRevision, Error>,
        cx: &mut Context<Self>,
    ) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        if let (Some(older), Some(latest)) = (&mut tab.older, &tab.content) {
            older.text = match result {
                Ok(text) => Text::read(Box::new(text), latest, cx),
                Err(error) => Text::Failed(error.to_string()),
            };
            cx.notify();
        }
    }

    /// Compares the revision on show with the document as it now is, and
    /// reads it again if that failed.
    pub(super) fn compare_older(&mut self, id: &str, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.get_mut(id) else {
            return;
        };
        let (Some(older), Some(content)) = (tab.older.take(), &tab.content) else {
            return;
        };
        let text = match older.text {
            Text::Read { text, latest, .. } if latest != content.revision() => {
                Text::read(text, content, cx)
            }
            Text::Failed(_) => return self.read_revision(id.to_owned(), older.revision, cx),
            text => text,
        };
        tab.older = Some(Older { text, ..older });
    }

    fn leave_revision(&mut self, cx: &mut Context<Self>) {
        if let Some(tab) = self.documents.open.active_mut() {
            tab.older = None;
            tab.show_from_top();
            cx.notify();
        }
    }
}

pub(super) fn render(
    this: &Projects,
    document: &OpenDocument,
    older: &Older,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Div {
    let text = match &older.text {
        Text::Reading { .. } => {
            feedback::loading_line(tokens, "document-revision-loading", "Loading revision…")
                .into_any_element()
        }
        Text::Failed(error) => failure(error, tokens, cx),
        Text::Read { comparison, .. } => comparison.clone().into_any_element(),
    };
    v_flex()
        .min_w_0()
        .gap_4()
        .children(super::review::read_error(this, document, tokens, cx))
        .child(notice(this, document, older, tokens, cx))
        .child(text)
}

fn notice(
    this: &Projects,
    document: &OpenDocument,
    older: &Older,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let revision = &older.revision;
    let (number, latest) = (revision.number, document.revision());
    let saved = saved(revision.saved_by.as_ref(), revision.saved_at);
    let title = format!("Revision {number}, {saved}.");
    let mut message = format!("The marks show what has changed since, up to revision {latest}.");
    let drafting = document.editing().is_some();
    let may_restore = !drafting && this.may_edit(document);
    let mut actions = Vec::new();
    if may_restore {
        let label = if document.requires_review() {
            message +=
                " A shared draft will replace any current review. Publication requires approval.";
            format!("Propose revision {number}")
        } else {
            message += &format!(
                " Restoring it makes revision {}; nothing is lost.",
                latest + 1
            );
            format!("Restore revision {number}")
        };
        actions.push(
            action_button(
                "document-restore",
                Intent::Primary,
                Some(IconName::RotateCcw),
                label,
            )
            .disabled(older.reading() || this.editing_held() || !document.review_ready())
            .on_click(cx.listener(|this, _, window, cx| this.restore_revision(window, cx))),
        );
    }
    let back = if drafting {
        "Back to your draft"
    } else {
        "Back to the latest"
    };
    actions.push(
        action_button("document-latest", Intent::Neutral, None, back)
            .on_click(cx.listener(|this, _, _, cx| this.leave_revision(cx))),
    );
    feedback::notice(
        tokens,
        "document-revision",
        NoticeKind::Info,
        words(title, message),
        actions,
    )
}
