//! Recovery for replies whose original message has dropped from history.

mod save;

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, ClipboardItem, Entity, InteractiveElement as _, IntoElement, ParentElement as _,
    SharedString, Styled as _, TestSupportExt as _, WeakEntity, div,
};
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::{Tokens, truncated, workspace};
use subspace_framework::lucide::IconName;

use crate::compose::reply::{GONE, ReplyDraft};
use crate::conversation::Conversation;

pub(super) fn missing(
    drafts: Vec<Entity<ReplyDraft>>,
    conversation: &Entity<Conversation>,
    cx: &App,
) -> Option<impl IntoElement> {
    if drafts.is_empty() {
        return None;
    }
    let tokens = Tokens::current(cx);
    Some(
        workspace::section("Unsent replies", cx)
            .id("irc-unavailable-replies")
            .test_support()
            .child(
                div()
                    .text_size(tokens.secondary_size())
                    .text_color(tokens.muted)
                    .child(GONE),
            )
            .children(
                drafts
                    .into_iter()
                    .map(|draft| recovery(draft, conversation.downgrade(), &tokens, cx)),
            ),
    )
}

fn recovery(
    draft: Entity<ReplyDraft>,
    conversation: WeakEntity<Conversation>,
    tokens: &Tokens,
    cx: &App,
) -> impl IntoElement {
    let root = draft.read(cx).root().to_owned();
    let text = recoverable_text(draft.read(cx), cx);
    let has_text = !text.is_empty();
    let tray = &draft.read(cx).tray;
    let files = tray.items.len();
    let unconfirmed = tray.awaiting_echo() || tray.delivery_unknown();
    let save_files = save::buttons(&root, &tray.items, &conversation);
    let copy = action_button(
        SharedString::from(format!("irc-copy-reply:{root}")),
        Intent::Quiet,
        Some(IconName::Copy),
        "Copy draft",
    )
    .on_click(move |_, _, cx| {
        cx.write_to_clipboard(ClipboardItem::new_string(recoverable_text(
            draft.read(cx),
            cx,
        )))
    });
    let discard = action_button(
        SharedString::from(format!("irc-discard-reply:{root}")),
        Intent::Quiet,
        Some(IconName::X),
        "Discard draft",
    )
    .on_click(move |_, window, cx| {
        _ = conversation.update(cx, |conversation, cx| {
            conversation.reply_drafts.remove(&root);
            cx.emit(crate::conversation::ConversationEvent::DraftsChanged);
        });
        window.refresh();
    });
    v_flex()
        .min_w_0()
        .gap_1()
        .when(has_text, |item| {
            item.child(
                truncated::text("irc-unsent-reply-text", text).text_size(tokens.secondary_size()),
            )
        })
        .children((files > 0).then(|| attachment_count(files, unconfirmed, tokens)))
        .child(
            h_flex()
                .gap_1()
                .flex_wrap()
                .when(has_text, |actions| actions.child(copy))
                .children(save_files)
                .child(discard),
        )
}

fn attachment_count(files: usize, unconfirmed: bool, tokens: &Tokens) -> impl IntoElement {
    let noun = if files == 1 {
        "attachment"
    } else {
        "attachments"
    };
    let text = if unconfirmed {
        format!("{files} {noun} · delivery unconfirmed")
    } else {
        format!("{files} unsent {noun}")
    };
    div()
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(text)
}

/// Keep the original text of each draft converted into a Markdown attachment.
fn recoverable_text(draft: &ReplyDraft, cx: &App) -> String {
    let text = draft.text(cx);
    draft
        .tray
        .items
        .iter()
        .filter_map(|item| item.origin.as_deref())
        .chain(
            draft
                .tray
                .retained_text()
                .filter(|held| !held.is_empty() && *held != text),
        )
        .chain((!text.is_empty()).then_some(text.as_str()))
        .collect::<Vec<_>>()
        .join("\n\n")
}
