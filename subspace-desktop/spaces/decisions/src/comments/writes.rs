//! Writing comments: post, reply, edit and delete, each once and at the
//! version shown. A refused write keeps its text and says why; a conflict
//! reads the comments again so the person sees what changed, and the next
//! save goes over the version they now see.

use gpui_kit::{AppContext as _, Context, Window};
use subspace_api_client::decision_comments::DecisionCommentError;
use subspace_api_client::model::DecisionComment;

use super::{Slot, Write};
use crate::Decisions;

// qual:allow(coupling, oi) reason: "Each write lands in the Space's comment state and the page's composers, under the account it was sent for."
impl Decisions {
    /// Whether the signed-in person may write comments here.
    pub(crate) fn can_comment(&self) -> bool {
        crate::author::available()
            && self.session.account.is_some()
            && self.lease.is_some()
            && self.history.snapshot().is_none()
    }

    /// Whether the signed-in person may edit `comment`: they wrote it.
    pub(crate) fn can_edit_comment(&self, comment: &DecisionComment) -> bool {
        !comment.deleted()
            && self.can_comment()
            && comment.can_edit.unwrap_or_else(|| self.wrote(comment))
    }

    /// Whether the signed-in person may delete `comment`: they wrote it, or
    /// they administer the organisation.
    pub(crate) fn can_delete_comment(&self, comment: &DecisionComment) -> bool {
        let admin = self.session.account.as_ref().is_some_and(|me| me.is_admin);
        !comment.deleted()
            && self.can_comment()
            && comment
                .can_delete
                .unwrap_or_else(|| admin || self.wrote(comment))
    }

    fn wrote(&self, comment: &DecisionComment) -> bool {
        self.session
            .account
            .as_ref()
            .is_some_and(|me| me.user_id == comment.author.user_id)
    }

    /// Sends what composer `slot` holds.
    pub(crate) fn submit_comment(
        &mut self,
        slot: Slot,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self.comments.as_ref() else {
            return;
        };
        let decision = comments.decision.clone();
        let body = text.to_owned();
        let write = match &slot {
            Slot::Root | Slot::Reply(_) => Write::Post {
                decision,
                body,
                parent: slot.root().map(str::to_owned),
            },
            Slot::Edit(id) => {
                let Some(version) = self.edit_version(id) else {
                    return;
                };
                Write::Edit {
                    decision,
                    comment: id.clone(),
                    version,
                    body,
                }
            }
            Slot::Delete(_) => return,
        };
        self.send_comment(slot, write, window, cx);
    }

    /// The version an edit goes over: the one it started from, or after a
    /// conflict, the one the person now sees.
    fn edit_version(&self, id: &str) -> Option<i64> {
        let comments = self.comments.as_ref()?;
        let (_, started, _) = comments.edit.as_ref().filter(|(at, _, _)| at == id)?;
        let conflicted = comments.notice_for(&Slot::Edit(id.to_owned())).is_some();
        Some(match comments.find(id) {
            Some(current) if conflicted => current.version,
            _ => *started,
        })
    }

    /// Deletes comment `id` at the version shown, once confirmed.
    pub(crate) fn confirm_delete(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(comments) = self.comments.as_ref() else {
            return;
        };
        let Some(current) = comments.find(id) else {
            return;
        };
        let write = Write::Delete {
            decision: comments.decision.clone(),
            comment: id.to_owned(),
            version: current.version,
        };
        self.send_comment(Slot::Delete(id.to_owned()), write, window, cx);
    }

    fn send_comment(
        &mut self,
        slot: Slot,
        write: Write,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        if comments.sending.is_some() {
            return;
        }
        comments.sending = Some(slot.clone());
        if let Some(composer) = comments.composer(&slot) {
            composer.update(cx, |composer, cx| composer.set_busy(true, cx));
        }
        let service = self.comment_service.write.clone();
        let lease = self.lease.clone();
        let sent = write.clone();
        let task = cx.background_spawn(async move { service(&sent, lease.as_ref()) });
        comments._write = Some(cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            _ = this.update_in(cx, |this, window, cx| {
                this.land_write(&slot, &write, result, window, cx);
            });
        }));
        cx.notify();
    }

    fn land_write(
        &mut self,
        slot: &Slot,
        write: &Write,
        result: Result<Option<DecisionComment>, DecisionCommentError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) {
            return;
        }
        let decision = match write {
            Write::Post { decision, .. }
            | Write::Edit { decision, .. }
            | Write::Delete { decision, .. } => decision,
        };
        let Some(comments) = self
            .comments
            .as_mut()
            .filter(|comments| &comments.decision == decision)
        else {
            return;
        };
        comments.sending = None;
        if let Some(composer) = comments.composer(slot) {
            composer.update(cx, |composer, cx| composer.set_busy(false, cx));
        }
        match result {
            Ok(written) => self.written(slot, written, window, cx),
            Err(error) => self.refused(slot, &error, cx),
        }
        cx.notify();
    }

    fn written(
        &mut self,
        slot: &Slot,
        written: Option<DecisionComment>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        comments.notice = None;
        match (slot, written) {
            (Slot::Root, Some(comment)) => {
                super::merge(&mut comments.roots, vec![comment]);
                let composer = comments.root.composer.clone();
                composer.update(cx, |composer, cx| composer.set_text("", window, cx));
            }
            (Slot::Reply(root), Some(comment)) => {
                let thread = comments.threads.entry(root.clone()).or_default();
                thread.open = true;
                super::merge(&mut thread.items, vec![comment]);
                if let Some(root) = comments.roots.iter_mut().find(|known| &known.id == root) {
                    root.reply_count = root.reply_count.saturating_add(1);
                }
                comments.reply = None;
            }
            (Slot::Edit(_), Some(comment)) => {
                if let Some(known) = comments.find_mut(&comment.id) {
                    *known = comment;
                }
                comments.edit = None;
            }
            (Slot::Delete(id), _) => {
                if let Some(known) = comments.find_mut(id) {
                    known.deleted_at = Some(chrono::Utc::now().to_rfc3339());
                    known.body.clear();
                }
                comments.deleting = None;
            }
            _ => {}
        }
    }

    fn refused(&mut self, slot: &Slot, error: &DecisionCommentError, cx: &mut Context<Self>) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let words = refusal_words(slot, error);
        if let Some(composer) = comments.composer(slot) {
            composer.update(cx, |composer, cx| composer.set_error(words.clone(), cx));
        }
        comments.notice = Some((slot.clone(), words));
        // What changed, or what may have landed, shows before another try.
        if matches!(
            error,
            DecisionCommentError::Conflict | DecisionCommentError::Unconfirmed
        ) {
            self.read_comments(cx);
        }
    }
}

impl super::Comments {
    /// The composer that sent from `slot`, while it is open.
    fn composer(
        &self,
        slot: &Slot,
    ) -> Option<gpui_kit::Entity<subspace_framework::dashboard::composer::Composer>> {
        match slot {
            Slot::Root => Some(self.root.composer.clone()),
            Slot::Reply(root) => self
                .reply
                .as_ref()
                .filter(|(at, _)| at == root)
                .map(|(_, draft)| draft.composer.clone()),
            Slot::Edit(id) => self
                .edit
                .as_ref()
                .filter(|(at, _, _)| at == id)
                .map(|(_, _, draft)| draft.composer.clone()),
            Slot::Delete(_) => None,
        }
    }
}

/// Why a write from `slot` was refused, in words that say what to do next.
fn refusal_words(slot: &Slot, error: &DecisionCommentError) -> String {
    match (slot, error) {
        (Slot::Edit(_), DecisionCommentError::Conflict) => {
            "Someone changed this comment while you were editing. Its current text now shows; save again to replace it with yours.".to_owned()
        }
        (Slot::Delete(_), DecisionCommentError::Conflict) => {
            "This comment changed since you read it. Check its current text, then delete it again.".to_owned()
        }
        (_, DecisionCommentError::Unconfirmed) => {
            "The comment may have been posted. Check the comments before you post it again.".to_owned()
        }
        (_, error) => error.to_string(),
    }
}
