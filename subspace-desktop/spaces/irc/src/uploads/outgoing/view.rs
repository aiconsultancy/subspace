//! The tray above the composer: one small thumbnail per attachment with ×,
//! "Check upload" for an upload that may have completed, the limit notice
//! and file picker. Who can see files is said at the end of the
//! channel composer’s destination row.
use super::{ItemState, Owner, Pending, Phase, Tray};
use gpui_kit::component::{Disableable as _, Sizable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, Entity, IntoElement, ParentElement as _, SharedString, Styled as _, div,
};
use subspace_framework::dashboard::{
    ChatInput, Tokens,
    action::{Intent, action_button},
    icon_button::IconButton,
};
use subspace_framework::lucide::IconName;

mod tile;

/// Who can read an attachment, in full: the accessible name of the hint
/// row's shorter notice.
pub(crate) const VISIBILITY: &str =
    "Visible to signed-in Subspace users for 30 days. Don’t paste credentials into chat.";

/// The same attachment controls and highlighted editor for either destination.
pub(crate) fn editor<O: Owner>(
    input: &Entity<ChatInput>,
    tray: &Tray,
    enabled: bool,
    list: impl IntoElement,
    cx: &mut Context<O>,
) -> impl IntoElement {
    let owner = cx.weak_entity();
    let drop = subspace_framework::dashboard::chat_input::file_drop::target(
        input.clone(),
        enabled,
        move |paths, _, cx| {
            _ = owner.update(cx, |owner, cx| super::paths(owner, paths.0.to_vec(), cx));
        },
        cx,
    );
    v_flex()
        .min_w_0()
        .w_full()
        .gap_1()
        .children(enabled.then(|| controls(input, tray, cx)))
        .child(list)
        .child(drop)
}

fn controls<O: Owner>(input: &Entity<ChatInput>, tray: &Tray, cx: &mut Context<O>) -> AnyElement {
    let tokens = Tokens::current(cx);
    let idle = tray.idle();
    let row = (!tray.is_empty()).then(|| {
        h_flex().flex_wrap().gap_2().children(
            tray.items
                .iter()
                .map(|item| tile::thumbnail(item, idle, cx)),
        )
    });
    let checks: Vec<AnyElement> = tray
        .items
        .iter()
        .filter_map(|item| match &item.state {
            ItemState::Ready(p) if p.uncertain => Some(check(p, idle, cx)),
            _ => None,
        })
        .collect();
    let empty = input.read(cx).text(cx).trim().is_empty();
    v_flex()
        .gap_1p5()
        .px_2()
        .py_1()
        .children(row)
        .children(status_line(tray, &tokens, cx))
        .children(
            tray.notice
                .map(|text| div().text_sm().text_color(tokens.orange).child(text)),
        )
        .children((!checks.is_empty()).then(|| h_flex().gap_2().children(checks)))
        .children((!empty).then(|| attach_draft(idle, cx)))
        .into_any_element()
}

/// The tray's status, with **Dismiss** once IRC has written the message.
fn status_line<O: Owner>(
    tray: &Tray,
    tokens: &Tokens,
    cx: &mut Context<O>,
) -> Option<gpui_kit::Div> {
    let dismiss = tray.awaiting_echo().then(|| {
        action_button(
            "irc-dismiss-attachments",
            Intent::Quiet,
            Some(IconName::X),
            "Dismiss",
        )
        .on_click(cx.listener(|this, _, _, cx| super::dismiss(this, cx)))
    });
    let recover = tray.can_recover().then(|| {
        action_button(
            "irc-recover-attachments",
            Intent::Quiet,
            None,
            "Recover draft",
        )
        .on_click(cx.listener(|this, _, window, cx| super::follow::recover(this, window, cx)))
    });
    status(tray).map(|text| {
        h_flex()
            .gap_2()
            .child(div().text_sm().text_color(tokens.muted).child(text))
            .children(dismiss)
            .children(recover)
    })
}

/// Converts the current channel draft to a Markdown file.
fn attach_draft<O: Owner>(idle: bool, cx: &mut Context<O>) -> IconButton {
    action_button(
        "irc-send-attachment",
        Intent::Quiet,
        Some(IconName::FileText),
        "Attach draft as Markdown",
    )
    .small()
    .disabled(!idle)
    .on_click(cx.listener(|this, _, window, cx| super::text(this, window, cx)))
}

/// What the tray is doing, while it is doing something.
fn status(tray: &Tray) -> Option<String> {
    match &tray.phase {
        Phase::Idle => None,
        Phase::Recovery { .. } => Some("Earlier attachment draft kept.".to_owned()),
        Phase::Uploading { .. } => {
            let done = tray
                .items
                .iter()
                .filter(|item| matches!(&item.state, ItemState::Ready(p) if p.uploaded.is_some()))
                .count();
            Some(format!("Uploading {} of {}…", done + 1, tray.items.len()))
        }
        Phase::Queued {
            delivery: super::Delivery::Pending,
            ..
        } => Some("Sending message…".to_owned()),
        Phase::Queued {
            delivery: super::Delivery::Written,
            ..
        } => Some("Waiting for delivery confirmation.".to_owned()),
        Phase::Queued {
            delivery: super::Delivery::Unknown,
            ..
        } => Some("Delivery unknown. Check the conversation before retrying.".to_owned()),
    }
}

fn check<O: Owner>(p: &Pending, idle: bool, cx: &mut Context<O>) -> AnyElement {
    let id = p.draft.id().to_owned();
    action_button(
        SharedString::from(format!("irc-check-upload:{id}")),
        Intent::Neutral,
        Some(IconName::RefreshCw),
        format!("Check upload: {}", p.draft.name()),
    )
    .disabled(p.busy || !idle)
    .on_click(cx.listener(move |this, _, _, cx| super::check(this, &id, cx)))
    .into_any_element()
}
