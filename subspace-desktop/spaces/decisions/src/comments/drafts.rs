//! Opening and closing the composers: a reply under its root, an edit at
//! the version shown, the delete confirmation, and Cancel. A decision's
//! drafts are put aside while the person browses another decision and come
//! back with it; signing out drops them.

use std::collections::HashMap;

use gpui_kit::{AppContext as _, Context, Entity, Window};
use subspace_api_client::mentions::completion::member_markup;
use subspace_framework::dashboard::composer::mention::{MentionCompletion, MentionPeople};
use subspace_framework::dashboard::composer::{Composer, ComposerEvent};

use super::{Comments, Draft, Drafts, Origin, Slot};
use crate::Decisions;

/// An empty composer for `slot` on `decision`.
fn draft(
    decision: &str,
    slot: Slot,
    people: &Entity<MentionPeople>,
    window: &mut Window,
    cx: &mut Context<Decisions>,
) -> Draft {
    let (label, placeholder, submit) = match slot {
        Slot::Root => (
            "New comment",
            "Leave a comment. Type @ to mention someone.",
            "Comment",
        ),
        Slot::Reply(_) => ("Reply", "Write a reply", "Reply"),
        Slot::Edit(_) => ("Edit comment", "Edit the comment", "Save"),
    };
    let composer = cx.new(|cx| {
        let mut composer = Composer::new(label, placeholder, window, cx);
        composer.set_retained(slot == Slot::Root, cx);
        composer.set_submit_label(submit, cx);
        composer
    });
    let view = cx.new(|cx| {
        MentionCompletion::new(composer.clone(), people.clone(), member_markup, window, cx)
    });
    let decision = decision.to_owned();
    let events = cx.subscribe_in(
        &composer,
        window,
        move |this, _, event, window, cx| match event {
            ComposerEvent::Submit(text) => {
                this.submit_comment(&decision, slot.clone(), text, window, cx);
            }
            ComposerEvent::Cancel => this.cancel_comment(&decision, &slot, window, cx),
        },
    );
    Draft {
        view,
        composer,
        _events: events,
    }
}

// qual:allow(coupling, oi) reason: "Opening a composer creates it in the Space's comment state with the project's people for mention completion."
impl Decisions {
    /// The comments of `decision`, with the drafts left there earlier, in
    /// place of the comments shown before.
    pub(super) fn open_comments(
        &mut self,
        decision: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.leave_comments(cx);
        let drafts = self.comment_drafts.remove(&decision).unwrap_or_else(|| {
            let root = draft(&decision, Slot::Root, &self.mention_people, window, cx);
            Drafts {
                root,
                replies: HashMap::new(),
                edits: HashMap::new(),
            }
        });
        self.comments = Some(Comments::new(decision, drafts));
    }

    /// Stops showing comments, putting the decision's drafts aside unless
    /// they hold nothing.
    pub(crate) fn leave_comments(&mut self, cx: &mut Context<Self>) {
        self.decision_updates = None;
        let Some(comments) = self.comments.take() else {
            return;
        };
        if !comments.drafts.idle(cx) {
            self.comment_drafts
                .insert(comments.decision, comments.drafts);
        }
    }

    /// Opens the reply composer under root `root`, and its replies; a reply
    /// already started there keeps its text.
    pub(crate) fn start_reply(&mut self, root: &str, window: &mut Window, cx: &mut Context<Self>) {
        let people = self.mention_people.clone();
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let decision = comments.decision.clone();
        let slot = Slot::Reply(root.to_owned());
        let reply = comments
            .drafts
            .replies
            .entry(root.to_owned())
            .or_insert_with(|| draft(&decision, slot, &people, window, cx));
        reply
            .composer
            .update(cx, |composer, cx| composer.focus(window, cx));
        let open = comments.threads.get(root).is_some_and(|thread| thread.open);
        if !open {
            self.toggle_thread(root, cx);
        }
        cx.notify();
    }

    /// Opens comment `id` for editing at the version shown; an edit already
    /// started there keeps its text.
    pub(crate) fn start_edit(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let people = self.mention_people.clone();
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let Some((body, version)) = comments
            .find(id)
            .map(|comment| (comment.body.clone(), comment.version))
        else {
            return;
        };
        let decision = comments.decision.clone();
        let slot = Slot::Edit(id.to_owned());
        let (_, edit) = comments
            .drafts
            .edits
            .entry(id.to_owned())
            .or_insert_with(|| {
                let edit = draft(&decision, slot, &people, window, cx);
                edit.composer
                    .update(cx, |composer, cx| composer.set_text(&body, window, cx));
                (version, edit)
            });
        edit.composer
            .update(cx, |composer, cx| composer.focus(window, cx));
        cx.notify();
    }

    /// Asks to confirm deleting comment `id`, or stops asking.
    pub(crate) fn ask_delete(&mut self, id: Option<&str>, cx: &mut Context<Self>) {
        if let Some(comments) = self.comments.as_mut() {
            if matches!(comments.notice, Some((Origin::Delete(_), _))) {
                comments.notice = None;
            }
            comments.deleting = id.map(str::to_owned);
            cx.notify();
        }
    }

    /// Composer `slot` on `decision` was left: the new comment's text stays
    /// and focus moves out of it; a reply or an edit, already asked about
    /// its changes, closes.
    pub(crate) fn cancel_comment(
        &mut self,
        decision: &str,
        slot: &Slot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self
            .comments
            .as_mut()
            .filter(|comments| comments.decision == decision)
        else {
            return;
        };
        let origin = Origin::Composer(slot.clone());
        if comments.sending.as_ref() == Some(&origin) {
            return;
        }
        if comments
            .notice
            .as_ref()
            .is_some_and(|(at, _)| at == &origin)
        {
            comments.notice = None;
        }
        match slot {
            Slot::Root => self.focus.focus(window, cx),
            Slot::Reply(root) => _ = comments.drafts.replies.remove(root),
            Slot::Edit(id) => _ = comments.drafts.edits.remove(id),
        }
        cx.notify();
    }
}
