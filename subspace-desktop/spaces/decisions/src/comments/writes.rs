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
        let drafts = &mut comments.drafts;
        if drafts.sending.is_some() {
            return;
        }
        drafts.sending = Some(origin.clone());
        if let Some(composer) = drafts.composer_of(&origin) {
            composer.update(cx, |composer, cx| composer.set_busy(true, cx));
        }
        let service = self.comment_service.write.clone();
        let lease = self.lease.clone();
        let decision = comments.decision.clone();
        let task = cx.background_spawn(async move { service(&write, lease.as_ref()) });
        drafts._write = Some(cx.spawn_in(window, async move |this, cx| {
            let result = task.await;
            _ = this.update_in(cx, |this, window, cx| {
                this.land_write(&decision, &origin, result, window, cx);
            });
        }));
        cx.notify();
    }

    /// A write's outcome lands in its decision's drafts, shown or put
    /// aside, and on the page when the decision shows.
    fn land_write(
        &mut self,
        decision: &str,
        origin: &Origin,
        result: Result<Option<DecisionComment>, DecisionCommentError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.follow_account(cx) {
            return;
        }
        let Some(drafts) = self.drafts_of(decision) else {
            return;
        };
        drafts.landed(origin, &result, window, cx);
        let shown = self
            .comments
            .as_ref()
            .is_some_and(|comments| comments.decision == decision);
        if shown {
            self.show_write(origin, result, cx);
        } else if self
            .comment_drafts
            .get(decision)
            .is_some_and(|drafts| drafts.idle(cx))
        {
            self.comment_drafts.remove(decision);
        }
        cx.notify();
    }

    /// `decision`'s drafts: on the page, or put aside while it is not shown.
    fn drafts_of(&mut self, decision: &str) -> Option<&mut super::Drafts> {
        match self.comments.as_mut() {
            Some(comments) if comments.decision == decision => Some(&mut comments.drafts),
            _ => self.comment_drafts.get_mut(decision),
        }
    }

    /// What a write's outcome changes on the page: the comment it wrote,
    /// the comment it deleted, or a read of what changed.
    fn show_write(
        &mut self,
        origin: &Origin,
        result: Result<Option<DecisionComment>, DecisionCommentError>,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        match (origin, result) {
            (Origin::Delete(id), Ok(_)) => {
                if let Some(known) = comments.find_mut(id) {
                    known.deleted_at = Some(chrono::Utc::now().to_rfc3339());
                    known.body.clear();
                }
                comments.deleting = None;
            }
            (Origin::Composer(slot), Ok(Some(comment))) => comments.land(slot, comment),
            // What changed, or what may have landed, shows before another try.
            (_, Err(DecisionCommentError::Conflict | DecisionCommentError::Unconfirmed)) => {
                self.read_comments(cx);
            }
            _ => {}
        }
    }
}

impl super::Drafts {
    /// The composer a write came from, while it is open.
    fn composer_of(
        &self,
        origin: &Origin,
    ) -> Option<gpui_kit::Entity<subspace_framework::dashboard::composer::Composer>> {
        match origin {
            Origin::Composer(slot) => self.composer(slot),
            Origin::Delete(_) => None,
        }
    }

    /// The write from `origin` is done: its composer is free again, and
    /// emptied or closed once the comment was written, or shows why not.
    fn landed(
        &mut self,
        origin: &Origin,
        result: &Result<Option<DecisionComment>, DecisionCommentError>,
        window: &mut Window,
        cx: &mut Context<Decisions>,
    ) {
        self.sending = None;
        let composer = self.composer_of(origin);
        if let Some(composer) = &composer {
            composer.update(cx, |composer, cx| composer.set_busy(false, cx));
        }
        let error = match result {
            Ok(written) => {
                self.notice = None;
                if written.is_some() {
                    self.close(origin, window, cx);
                }
                return;
            }
            Err(error) => error,
        };
        let words = refusal_words(origin, error);
        if let Some(composer) = composer {
            composer.update(cx, |composer, cx| composer.set_error(words.clone(), cx));
        }
        self.notice = Some((origin.clone(), words));
    }

    /// Empties the new comment, or closes the reply or edit, that `origin`
    /// sent.
    fn close(&mut self, origin: &Origin, window: &mut Window, cx: &mut Context<Decisions>) {
        match origin {
            Origin::Composer(Slot::Root) => {
                let composer = self.root.composer.clone();
                composer.update(cx, |composer, cx| composer.set_text("", window, cx));
            }
            Origin::Composer(Slot::Reply(root)) => _ = self.replies.remove(root),
            Origin::Composer(Slot::Edit(id)) => _ = self.edits.remove(id),
            Origin::Delete(_) => {}
        }
    }
}

impl super::Comments {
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
