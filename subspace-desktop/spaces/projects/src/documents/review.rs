//! Shared drafts live on the document tab. Sharing takes a copy of the editor
//! at that instant and leaves the person's private draft and autosave alone.
mod recovery;
mod view;
pub(super) use view::{read_error, render};

use gpui_kit::{
    AppContext as _, Context, Entity, Task, Window,
    component::input::{InputState, TextareaState},
};
use subspace_api_client::{
    Error,
    documents::reviews::{Review, ReviewAction, Status},
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use super::{
    OpenDocument,
    compare::view::{Comparison, Named},
};
use crate::{Projects, requests::ProjectScope};

#[derive(Default)]
pub(super) struct Panel {
    read: Option<Task<()>>,
    state: Option<Review>,
    comparison: Option<Entity<Comparison>>,
    response: Option<Response>,
    recovery: Option<(u32, Entity<InputState>)>,
    error: Option<String>,
}

const PASSAGE_MAX_ROWS: usize = 4;

struct Response {
    number: u32,
    feedback: Entity<InputState>,
    quote: Entity<TextareaState>,
}

impl Panel {
    pub(super) fn comparing(&self) -> bool {
        self.comparison.is_some()
    }

    pub(super) fn reading(&self) -> bool {
        self.read.is_some()
    }

    fn number(&self) -> u32 {
        self.state
            .as_ref()
            .and_then(|state| state.draft.as_ref())
            .map_or(0, |draft| draft.number)
    }

    /// Drop remote text and tasks while the tab is away. Only show local input
    /// after a new successful access check.
    pub(super) fn pause(&mut self) {
        *self = Self {
            response: self.response.take(),
            recovery: self.recovery.take(),
            ..Self::default()
        };
    }

    fn stale_response(&self) -> Option<&Response> {
        let response = self.response.as_ref()?;
        let state = self.state.as_ref()?;
        (self.number() != response.number || !state.can_review).then_some(response)
    }

    fn replace(&mut self, state: Option<Review>) {
        let old = self.number();
        self.state = state;
        self.read = None;
        self.error = None;
        // The document may remain readable after contributor access ends.
        // Keep only the reviewer’s own words, never the draft or its quote.
        if self.state.as_ref().is_none_or(|state| !state.can_edit)
            && let Some(response) = self.response.take()
        {
            self.recovery = Some((response.number, response.feedback));
        }
        if old != self.number()
            || self
                .state
                .as_ref()
                .and_then(|s| s.draft.as_ref())
                .is_none_or(|d| d.status == Status::Approved)
        {
            self.comparison = None;
        }
    }
}

impl OpenDocument {
    pub(crate) fn review_ready(&self) -> bool {
        self.task.is_none()
            && !self.review.reading()
            && self.review.error.is_none()
            && !self.draft_moved()
    }

    pub(crate) fn requires_review(&self) -> bool {
        self.review
            .state
            .as_ref()
            .is_some_and(|state| state.can_edit)
    }

    /// Replacing an identical shared draft would retire its request or feedback.
    pub(crate) fn can_share_draft(&self, cx: &gpui_kit::App) -> bool {
        let (Some(editing), Some(doc)) = (self.shown_draft(), self.record()) else {
            return false;
        };
        let editor = editing.editor.read(cx);
        let shared = self
            .review
            .state
            .as_ref()
            .and_then(|state| state.draft.as_ref());
        self.review_ready()
            && self.requires_review()
            && self.draft_bar(cx).is_some_and(|bar| bar.can_publish)
            && !editor.matches_snapshot(&doc.title, &doc.content, cx)
            && !shared.is_some_and(|draft| {
                draft.base_version == doc.version
                    && editor.matches_snapshot(&draft.title, &draft.content, cx)
            })
    }

    fn comparison(&self, cx: &mut Context<Projects>) -> Option<Entity<Comparison>> {
        let doc = self.record()?;
        let draft = self.review.state.as_ref()?.draft.as_ref()?;
        let named = |name: String, title: &str, content: &str| Named {
            name: name.clone().into(),
            mark: name.into(),
            title: title.to_owned(),
            content: content.to_owned(),
        };
        let old = named(
            format!("Revision {}", doc.revision_number),
            &doc.title,
            &doc.content,
        );
        let new = named(
            format!("Draft {}", draft.number),
            &draft.title,
            &draft.content,
        );
        Some(cx.new(|cx| Comparison::new(old, new, cx)))
    }
}

// qual:allow(coupling, oi) reason: "The Space scopes requests to the current account, project and document tab."
impl Projects {
    pub(super) fn read_review(&mut self, id: &str, cx: &mut Context<Self>) {
        let (Some(scope), Some(tab)) = (
            ProjectScope::selected(self),
            self.documents.open.get_mut(id),
        ) else {
            return;
        };
        let Some(record) = tab
            .record()
            .filter(|doc| doc.home.is_some() && doc.archived_at.is_none())
        else {
            tab.review = Panel::default();
            return;
        };
        let document = record.id.clone();
        let id = id.to_owned();
        tab.review.read = Some(scope.spawn(
            move |client, _| client.document_review(&document),
            move |this, result, cx| {
                let Some(tab) = this.documents.open.get_mut(&id) else {
                    return;
                };
                match result {
                    Ok(state) => tab.review.replace(state),
                    Err(error) => {
                        tab.review.read = None;
                        if !crate::requests::transient_read(error) {
                            tab.review.replace(None);
                        }
                        if !matches!(error, Error::Unsupported) {
                            tab.review.error = Some(error.to_string());
                        }
                    }
                }
                cx.notify();
            },
            cx,
        ));
    }

    pub(crate) fn share_draft(&mut self, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.active() else {
            return;
        };
        let (Some(editor), Some(doc)) = (tab.shown_draft(), tab.record()) else {
            return;
        };
        if !tab.can_share_draft(cx) {
            return;
        }
        let text = editor.editor.read(cx).text(cx);
        self.write_review(
            ReviewAction::Share {
                version: doc.version,
                text,
            },
            cx,
        );
    }

    pub(super) fn propose_restore(&mut self, revision: String, cx: &mut Context<Self>) {
        let Some(doc) = self.documents.open.active().and_then(OpenDocument::record) else {
            return;
        };
        self.write_review(
            ReviewAction::Restore {
                version: doc.version,
                revision,
            },
            cx,
        );
    }

    fn write_review(&mut self, action: ReviewAction, cx: &mut Context<Self>) {
        let (Some(scope), Some(tab)) = (ProjectScope::selected(self), self.documents.open.active())
        else {
            return;
        };
        if self.editing_held() || !tab.requires_review() || !tab.review_ready() {
            return;
        }
        let number = tab.review.number();
        let id = tab.row.id.clone();
        let document = id.clone();
        let message = match action {
            ReviewAction::Share { .. } => "Shared a copy. Your private draft is still open.",
            ReviewAction::Restore { .. } => "Saved the revision as a shared draft.",
            ReviewAction::Request => "Review requested.",
            ReviewAction::Approve => "Approved and published.",
            ReviewAction::RequestChanges { .. } => "Changes requested.",
        };
        let publish = matches!(action, ReviewAction::Approve);
        let sending = matches!(action, ReviewAction::RequestChanges { .. });
        self.write_task = Some(scope.spawn(
            move |client, _| client.update_document_review(&document, number, action),
            move |this, result, cx| {
                this.write_task = None;
                let Some(tab) = this.documents.open.get_mut(&id) else {
                    return;
                };
                match result {
                    Ok(review) => {
                        if sending {
                            tab.review.response = None;
                        }
                        tab.review.replace(Some(review));
                        tab.older = None;
                        cx.emit(DashboardEvent::Toast(Toast::info(message)));
                        if publish {
                            this.reread_document(id, None, cx);
                            this.reread_section(cx);
                        }
                    }
                    Err(error) => this.reread_document(id, Some(error.to_string()), cx),
                }
                cx.notify();
            },
            cx,
        ));
        cx.notify();
    }

    fn toggle_response(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.documents.open.active_mut() else {
            return;
        };
        if tab.review.recovery.take().is_none() && tab.review.response.take().is_none() {
            tab.review.response = Some(Response {
                number: tab.review.number(),
                feedback: cx.new(|cx| InputState::new(window, cx)),
                quote: cx.new(|cx| {
                    TextareaState::new(window, cx)
                        .placeholder("Paste exact Markdown. Include nearby text if it repeats.")
                        .auto_grow(1, PASSAGE_MAX_ROWS)
                }),
            });
        }
        cx.notify();
    }

    fn send_feedback(&mut self, cx: &mut Context<Self>) {
        let Some(inputs) = self
            .documents
            .open
            .active()
            .filter(|tab| tab.review.stale_response().is_none())
            .and_then(|tab| tab.review.response.as_ref())
        else {
            return;
        };
        let feedback = inputs.feedback.read(cx).value().to_string();
        let quote = inputs.quote.read(cx).value().to_string();
        self.write_review(ReviewAction::RequestChanges { feedback, quote }, cx);
    }
}

#[cfg(test)]
mod tests;
