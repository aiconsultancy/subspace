//! A queued send completes once the runtime wrote it and every reference
//! has echoed back as our own line; then the tray clears, and the composer
//! too if it still holds the sent text. A refused send, or one the
//! connection lost while writing, keeps the tray and the draft and says
//! why. A queued send is never retried automatically.
use super::Owner;
use super::{Delivery, Echo, Phase, changed, error};
use gpui_kit::{Context, Window};
use subspace_client_irc::SendResult;

pub(crate) fn follow<O: Owner>(this: &mut O, cx: &mut Context<O>) {
    let Phase::Queued { id, delivery, .. } = &this.tray().phase else {
        return;
    };
    let id = *id;
    let answer = this.hub().update(cx, |hub, _| hub.state.take_send(id));
    match answer {
        Some(SendResult::Refused(problem)) => return refuse(this, &problem, cx),
        Some(SendResult::Uncertain(problem)) => unknown(this, Some(&problem), cx),
        Some(SendResult::Written) => {
            accept(this);
            cx.notify();
        }
        None if *delivery != Delivery::Unknown
            && !this.hub().read(cx).managed.admits(&this.buffer().network) =>
        {
            unknown(this, None, cx);
        }
        None => {}
    }
    settle_echo(this, cx);
}

fn settle_echo<O: Owner>(this: &mut O, cx: &mut Context<O>) {
    let Phase::Queued {
        echo,
        delivery: Delivery::Written | Delivery::Unknown,
        ..
    } = &this.tray().phase
    else {
        return;
    };
    let seen = this
        .hub()
        .read(cx)
        .state
        .buffer(this.buffer())
        .is_some_and(|b| {
            b.entries.iter().rev().any(|entry| {
                confirms_send(entry, echo, this.reply_root())
                    && b.live_own_messages.contains(&entry.seq)
            })
        });
    if !seen {
        return;
    }
    let Phase::Queued { text, window, .. } = std::mem::take(&mut this.tray_mut().phase) else {
        return;
    };
    this.tray_mut().items.clear();
    this.tray_mut().notice = None;
    clear_sent(this, text, window, cx);
    changed(this, cx);
}

/// A provisional local echo has no server identity or message ID.
fn confirms_send(entry: &crate::state::Entry, echo: &Echo, root: Option<&str>) -> bool {
    let line = &entry.line;
    let wire = !line.sent_here || line.id.is_some() || line.account.is_some();
    entry.seq > echo.after
        && line.own
        && wire
        && line.reply_to.as_deref() == root
        && line.text.lines().eq(echo.body.lines())
}

/// The runtime wrote every line: the text joins the recall history.
fn accept<O: Owner>(this: &mut O) {
    if let Phase::Queued { text, delivery, .. } = &mut this.tray_mut().phase {
        *delivery = Delivery::Written;
        if !text.trim().is_empty() {
            let text = text.clone();
            this.remember_sent(text);
        }
    }
}

/// The runtime sent nothing. The draft stays ready for an explicit retry.
fn refuse<O: Owner>(this: &mut O, problem: &str, cx: &mut Context<O>) {
    if let Phase::Queued { text, .. } = std::mem::take(&mut this.tray_mut().phase) {
        super::delivery::failed(this, text, problem, cx);
    }
}

fn unknown<O: Owner>(this: &mut O, problem: Option<&str>, cx: &mut Context<O>) {
    if let Phase::Queued { delivery, .. } = &mut this.tray_mut().phase {
        *delivery = Delivery::Unknown;
        if let Some(problem) = problem {
            error(this, problem, cx);
        }
        cx.notify();
    }
}

/// Restore the earlier draft once its editor has room for it.
pub(crate) fn recover<O: Owner>(this: &mut O, window: &mut Window, cx: &mut Context<O>) {
    let Some(text) = this
        .tray()
        .retained_text()
        .filter(|_| this.tray().can_recover())
    else {
        return;
    };
    let current = this.input().read(cx).text(cx);
    if !current.trim().is_empty() && current.trim() != text.trim() {
        error(
            this,
            "Send or clear the current message before restoring the attachment draft.",
            cx,
        );
        return;
    }
    let text = text.to_owned();
    this.tray_mut().phase = Phase::Idle;
    this.tray_mut().notice = None;
    if current.trim().is_empty() {
        this.input()
            .update(cx, |input, cx| input.set_text(&text, window, cx));
    }
    changed(this, cx);
}

/// Clears the composer only while it still holds exactly the sent text, so
/// anything typed during the upload stays.
fn clear_sent<O: Owner>(
    this: &O,
    text: String,
    window: gpui_kit::AnyWindowHandle,
    cx: &mut Context<O>,
) {
    if text.is_empty() {
        return;
    }
    let input = this.input().clone();
    cx.defer(move |cx| {
        let _ = window.update(cx, |_, window, cx| {
            input.update(cx, |input, cx| {
                if input.text(cx).trim() == text {
                    input.clear(window, cx);
                }
            });
        });
    });
}

/// Dismiss on a written message whose echo never came: clears the tray
/// without sending anything again.
pub(crate) fn dismiss<O: Owner>(this: &mut O, cx: &mut Context<O>) {
    if !this.tray().awaiting_echo() {
        return;
    }
    this.tray_mut().phase = Phase::Idle;
    this.tray_mut().items.clear();
    this.tray_mut().notice = None;
    changed(this, cx);
}
