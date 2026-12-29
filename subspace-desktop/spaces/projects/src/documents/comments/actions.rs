//! What a person may do with a comment and its thread. Nothing shows that the
//! app knows they may not do.

use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _, Window, div,
};
use subspace_api_client::documents::DocumentComment;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    comment_thread::DeleteQuestion,
    icon_button::IconButton,
};
use subspace_framework::lucide::IconName;

use super::{Place, Slot, pane::CommentsPane, row::SCOPE};

fn button(action: &str, id: &str, icon: IconName, label: &'static str) -> IconButton {
    action_button(
        SharedString::from(format!("document-comment-{action}:{id}")),
        Intent::Quiet,
        Some(icon),
        label,
    )
}

/// Edit for its author, and Delete for everyone who may write; or the question
/// before it is deleted.
pub(super) fn of_comment(
    pane: &CommentsPane,
    comment: &DocumentComment,
    tokens: &Tokens,
    cx: &mut Context<CommentsPane>,
) -> Option<AnyElement> {
    let id = &comment.id;
    let discussion = pane.discussion.read(cx);
    let editing = discussion.drafts.contains_key(&Slot::Edit(id.clone()));
    if comment.deleted_at.is_some() || editing || !pane.may_write(cx) {
        return None;
    }
    let target = (id.clone(), comment.version);
    if pane.asking.as_ref() == Some(&target) {
        return Some(question(pane, target, tokens, cx));
    }
    let own = discussion
        .me
        .as_ref()
        .is_some_and(|me| me.user_id == comment.actual_author.user_id);
    let author = &comment.actual_author.display_name;
    let edited = id.clone();
    let edit = own.then(|| {
        button("edit", id, IconName::Pencil, "Edit")
            .accessibility_label("Edit your comment")
            .on_click(cx.listener(move |this, _, window, cx| {
                this.start(Slot::Edit(edited.clone()), window, cx);
            }))
    });
    let delete = button("delete", id, IconName::Trash, "Delete")
        .accessibility_label(format!("Delete the comment by {author}"))
        .on_click(cx.listener(move |this, _, _, cx| this.ask_delete(Some(target.clone()), cx)));
    Some(row().children(edit).child(delete).into_any_element())
}

fn row() -> gpui_kit::Div {
    h_flex().w_full().min_w_0().flex_wrap().gap_2()
}

fn question(
    pane: &CommentsPane,
    (id, version): (String, i64),
    tokens: &Tokens,
    cx: &mut Context<CommentsPane>,
) -> AnyElement {
    let discussion = pane.discussion.read(cx);
    let place = Place::Delete(id.clone());
    let refused = discussion.refused.as_ref().filter(|(at, _)| *at == place);
    let question = DeleteQuestion {
        scope: SCOPE.into(),
        id: id.clone().into(),
        notice: refused.map(|(_, words)| words.clone().into()),
        deleting: discussion.sending.as_ref() == Some(&place),
    };
    let keep = cx.listener(|this, _, _, cx| this.ask_delete(None, cx));
    let delete = cx.listener(move |this, _, _, cx| {
        this.discussion
            .update(cx, |discussion, cx| discussion.delete(&id, version, cx));
    });
    question.render(keep, delete, tokens).into_any_element()
}

/// The reply that is being written, Reply and Resolve thread; or who resolved
/// it, and Reopen thread.
pub(super) fn of_thread(
    pane: &CommentsPane,
    root: &DocumentComment,
    tokens: &Tokens,
    cx: &mut Context<CommentsPane>,
) -> AnyElement {
    let id = &root.id;
    let slot = Slot::Reply(id.clone());
    let form = pane.form(&slot, tokens, cx);
    let refusal = pane.refusal(&Place::Resolve(id.clone()), tokens, cx);
    let resolved = root.resolved.then(|| {
        let words = match &root.resolved_by {
            Some(person) => format!("Resolved by {}", person.display_name),
            None => "Resolved".to_owned(),
        };
        div()
            .id(SharedString::from(format!("document-thread-resolved:{id}")))
            .test_support()
            .font_weight(FontWeight::SEMIBOLD)
            .text_color(tokens.green)
            .child(words)
    });
    let writable = pane.may_write(cx) && root.deleted_at.is_none();
    let buttons = writable.then(|| {
        let reply = (!root.resolved && form.is_none()).then(|| {
            button("reply", id, IconName::Reply, "Reply")
                .accessibility_label(format!("Reply to {}", root.actual_author.display_name))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.start(slot.clone(), window, cx);
                }))
        });
        let (icon, label) = if root.resolved {
            (IconName::RotateCcw, "Reopen thread")
        } else {
            (IconName::Check, "Resolve thread")
        };
        let (changed, resolve) = (id.clone(), !root.resolved);
        let sending = pane.discussion.read(cx).sending.is_some();
        let resolve = button("resolve", id, icon, label)
            .disabled(sending)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.discussion.update(cx, |discussion, cx| {
                    discussion.resolve(&changed, resolve, cx);
                });
            }));
        row().children(reply).child(resolve)
    });
    v_flex()
        .w_full()
        .min_w_0()
        .gap_2()
        .children(resolved)
        .children(form)
        .children(refusal)
        .children(buttons)
        .into_any_element()
}

// qual:allow(coupling, oi) reason: "The buttons of a comment act on the pane's forms and the shared discussion."
impl CommentsPane {
    fn start(&mut self, slot: Slot, window: &mut Window, cx: &mut Context<Self>) {
        self.discussion
            .update(cx, |discussion, cx| discussion.start(&slot, cx));
        self.write_in(&slot, window, cx);
    }

    /// Asks before the comment `id` is deleted, or stops asking.
    fn ask_delete(&mut self, id: Option<(String, i64)>, cx: &mut Context<Self>) {
        if let Some((asked, _)) = std::mem::replace(&mut self.asking, id) {
            self.discussion
                .update(cx, |discussion, _| discussion.settle(&Place::Delete(asked)));
        }
        cx.notify();
    }
}
