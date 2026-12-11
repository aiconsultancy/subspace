//! Writing comments: post, reply, edit and delete, each once and at the
//! version shown. A refused write keeps its text and says why; a conflict
//! reads the comments again so the person sees what changed, and the next
//! save goes over the version they now see.

use gpui_kit::{AppContext as _, Context, Window};
use subspace_api_client::decision_comments::DecisionCommentError;
use subspace_api_client::model::DecisionComment;

use super::{Origin, Slot, Write};
use crate::Decisions;

// qual:allow(coupling, oi) reason: "Each write lands in the Space's comment state and the page's composers, under the account it was sent for."
impl Decisions {
    /// Whether the signed-in person may write comments here: the shown
    /// decision's project is active, not archived.
    pub(crate) fn can_comment(&self) -> bool {
        crate::author::available()
            && self.session.account.is_some()
            && self.lease.is_some()
            && self.history.snapshot().is_none()
            && self
                .current_detail()
                .is_some_and(|detail| crate::author::active(&detail.item))
    }

    /// Whether the signed-in person may edit `comment`: they wrote it.
    pub(crate) fn can_edit_comment(&self, comment: &DecisionComment) -> bool {
        !comment.deleted() && self.can_comment() && self.wrote(comment)
    }

    /// Whether the signed-in person may delete `comment`: they wrote it, or
    /// they administer the organisation.
    pub(crate) fn can_delete_comment(&self, comment: &DecisionComment) -> bool {
        let admin = self.session.account.as_ref().is_some_and(|me| me.is_admin);
        !comment.deleted() && self.can_comment() && (admin || self.wrote(comment))
    }

    fn wrote(&self, comment: &DecisionComment) -> bool {
        self.session
            .account
            .as_ref()
            .is_some_and(|me| me.user_id == comment.author.user_id)
    }

    /// Sends what composer `slot` on `decision` holds.
    pub(crate) fn submit_comment(
        &mut self,
        decision: &str,
        slot: Slot,
        text: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.can_comment()
            || self
                .comments
                .as_ref()
                .is_none_or(|comments| comments.decision != decision)
        {
            return;
        }
        let decision = decision.to_owned();
        let body = text.to_owned();
        let write = match &slot {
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
            Slot::Root | Slot::Reply(_) => Write::Post {
                decision,
                body,
                parent: slot.root().map(str::to_owned),
            },
        };
        self.send_comment(Origin::Composer(slot), write, window, cx);
    }

    /// The version an edit goes over: the one it started from, or after a
    /// conflict, the one the person now sees.
    fn edit_version(&self, id: &str) -> Option<i64> {
        let comments = self.comments.as_ref()?;
        let (started, _) = comments.drafts.edits.get(id)?;
        let origin = Origin::Composer(Slot::Edit(id.to_owned()));
        let conflicted = comments.notice_for(&origin).is_some();
        Some(match comments.find(id) {
            Some(current) if conflicted => current.version,
            _ => *started,
        })
    }

    /// Deletes comment `id` at the version shown, once confirmed.
    pub(crate) fn confirm_delete(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(comments) = self.comments.as_ref().filter(|_| self.can_comment()) else {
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
        self.send_comment(Origin::Delete(id.to_owned()), write, window, cx);
    }

    fn send_comment(
        &mut self,
        origin: Origin,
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
        comments.sending = Some(origin.clone());
        if let Some(composer) = comments.composer(&origin) {
            composer.update(cx, |composer, cx| composer.set_busy(true, cx));
        }
        let service = self.comment_service.write.clone();
        let lease = self.lease.clone();
        let sent = write.clone();
        let task = cx.background_spawn(async move { service(&sent, lease.as_ref()) });
        comments._write = Some(cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            _ = this.update_in(cx, |this, window, cx| {
                this.land_write(&origin, &write, result, window, cx);
            });
        }));
        cx.notify();
    }

    fn land_write(
        &mut self,
        origin: &Origin,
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
        if let Some(composer) = comments.composer(origin) {
            composer.update(cx, |composer, cx| composer.set_busy(false, cx));
        }
        match result {
            Ok(written) => self.written(origin, written, window, cx),
            Err(error) => self.refused(origin, &error, cx),
        }
        cx.notify();
    }

    fn written(
        &mut self,
        origin: &Origin,
        written: Option<DecisionComment>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        comments.notice = None;
        let slot = match (origin, written) {
            (Origin::Delete(id), _) => {
                if let Some(known) = comments.find_mut(id) {
                    known.deleted_at = Some(chrono::Utc::now().to_rfc3339());
                    known.body.clear();
                }
                comments.deleting = None;
                return;
            }
            (Origin::Composer(slot), Some(comment)) => {
                comments.land(slot, comment);
                slot
            }
            (Origin::Composer(_), None) => return,
        };
        match slot {
            Slot::Root => {
                let composer = comments.drafts.root.composer.clone();
                composer.update(cx, |composer, cx| composer.set_text("", window, cx));
            }
            Slot::Reply(root) => _ = comments.drafts.replies.remove(root),
            Slot::Edit(id) => _ = comments.drafts.edits.remove(id),
        }
    }

    fn refused(&mut self, origin: &Origin, error: &DecisionCommentError, cx: &mut Context<Self>) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let words = refusal_words(origin, error);
        if let Some(composer) = comments.composer(origin) {
            composer.update(cx, |composer, cx| composer.set_error(words.clone(), cx));
        }
        comments.notice = Some((origin.clone(), words));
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
    /// The composer a write came from, while it is open.
    fn composer(
        &self,
        origin: &Origin,
    ) -> Option<gpui_kit::Entity<subspace_framework::dashboard::composer::Composer>> {
        match origin {
            Origin::Composer(slot) => self.drafts.composer(slot),
            Origin::Delete(_) => None,
        }
    }

    /// Puts `comment`, written from `slot`, where it shows.
    fn land(&mut self, slot: &Slot, comment: DecisionComment) {
        match slot {
            Slot::Root => super::merge(&mut self.roots, vec![comment]),
            Slot::Reply(root) => {
                let thread = self.threads.entry(root.clone()).or_default();
                thread.open = true;
                super::merge(&mut thread.items, vec![comment]);
                if let Some(root) = self.roots.iter_mut().find(|known| &known.id == root) {
                    root.reply_count = root.reply_count.saturating_add(1);
                }
            }
            Slot::Edit(_) => {
                if let Some(known) = self.find_mut(&comment.id) {
                    *known = comment;
                }
            }
        }
    }
}

/// Why a write was refused, in words that say what to do next.
fn refusal_words(origin: &Origin, error: &DecisionCommentError) -> String {
    match (origin, error) {
        (Origin::Composer(Slot::Edit(_)), DecisionCommentError::Conflict) => {
            "Someone changed this comment while you were editing. Its current text now shows; save again to replace it with yours.".to_owned()
        }
        (Origin::Delete(_), DecisionCommentError::Conflict) => {
            "This comment changed since you read it. Check its current text, then delete it again.".to_owned()
        }
        (_, DecisionCommentError::Unconfirmed) => {
            "The comment may have been posted. Check the comments before you post it again.".to_owned()
        }
        (_, error) => error.to_string(),
    }
}
