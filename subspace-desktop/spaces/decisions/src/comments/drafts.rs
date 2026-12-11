//! Opening and closing the composers: a reply under its root, an edit at
//! the version shown, the delete confirmation, and Cancel.

use gpui_kit::{Context, Window};

use super::{Slot, draft};
use crate::Decisions;

// qual:allow(coupling, oi) reason: "Opening a composer creates it in the Space's comment state with the project's people for mention completion."
impl Decisions {
    /// Opens the reply composer under root `root`, and its replies.
    pub(crate) fn start_reply(&mut self, root: &str, window: &mut Window, cx: &mut Context<Self>) {
        let people = self.mention_people.clone();
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        let reply = draft(Slot::Reply(root.to_owned()), &people, "", window, cx);
        reply
            .composer
            .update(cx, |composer, cx| composer.focus(window, cx));
        comments.reply = Some((root.to_owned(), reply));
        let open = comments.threads.get(root).is_some_and(|thread| thread.open);
        if !open {
            self.toggle_thread(root, cx);
        }
        cx.notify();
    }

    /// Opens comment `id` for editing at the version shown.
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
        let edit = draft(Slot::Edit(id.to_owned()), &people, &body, window, cx);
        edit.composer
            .update(cx, |composer, cx| composer.focus(window, cx));
        comments.edit = Some((id.to_owned(), version, edit));
        comments.notice = None;
        cx.notify();
    }

    /// Asks to confirm deleting comment `id`, or stops asking.
    pub(crate) fn ask_delete(&mut self, id: Option<&str>, cx: &mut Context<Self>) {
        if let Some(comments) = self.comments.as_mut() {
            comments.deleting = id.map(str::to_owned);
            comments.notice = None;
            cx.notify();
        }
    }

    /// The composer for `slot` closed: a new comment's text clears, a reply
    /// or an edit closes.
    pub(crate) fn cancel_comment(
        &mut self,
        slot: &Slot,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(comments) = self.comments.as_mut() else {
            return;
        };
        if comments.sending.as_ref() == Some(slot) {
            return;
        }
        if comments.notice.as_ref().is_some_and(|(at, _)| at == slot) {
            comments.notice = None;
        }
        match slot {
            Slot::Root => {
                let composer = comments.root.composer.clone();
                composer.update(cx, |composer, cx| composer.set_text("", window, cx));
            }
            Slot::Reply(_) => comments.reply = None,
            Slot::Edit(_) => comments.edit = None,
            Slot::Delete(_) => comments.deleting = None,
        }
        cx.notify();
    }
}
