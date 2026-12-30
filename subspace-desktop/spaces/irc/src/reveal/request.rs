//! A briefing names a root in its own channel. Resolve it through the
//! regular history loader before giving focus to a thread composer.
use gpui_kit::{App, Context};
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::{DashboardEvent, Toast};

use super::{Loading, Pending, settle};
use crate::hub::attention::{Request, thread_root};
use crate::{Irc, dock, thread};

pub(crate) fn reply(board: &mut Irc, buffer: BufferKey, request: Request, cx: &mut Context<Irc>) {
    board.reveal = None;
    dock::with_window(board, cx, move |board, _, cx| {
        if !current(board, &buffer, &request, cx) {
            return;
        }
        let root = thread_root(&request.action);
        let pending = Pending {
            buffer,
            id: root.unwrap_or_default().to_owned(),
            thread: true,
            reply: Some(Box::new(request)),
            open_after_load: false,
            loading: Loading::Queued,
        };
        if pending.id.is_empty() {
            deliver(board, pending, false, cx);
            return;
        }
        if let Some(view) = board.dock.open.get(&pending.buffer) {
            view.entity.update(cx, |v, cx| v.show_messages(cx));
        }
        board.reveal = Some(pending);
        settle(board, cx);
    });
}

/// Revalidate against the active reader and the origin, including after
/// a history fetch. A late reply must not move focus into another channel.
fn current(board: &Irc, buffer: &BufferKey, request: &Request, cx: &App) -> bool {
    let Some(hub) = board.hub.as_ref().map(|h| h.read(cx)) else {
        return false;
    };
    board.active
        && board.dock.focused.as_ref() == Some(buffer)
        && !board.comms.active
        && hub
            .request_buffer(&request.fleet, &request.action, cx)
            .as_ref()
            == Some(buffer)
        && hub
            .requests(cx)
            .iter()
            .any(|(fleet, action)| *fleet == request.fleet && **action == request.action)
}

fn has_root(board: &Irc, pending: &Pending, cx: &App) -> bool {
    let Some(held) = board
        .hub
        .as_ref()
        .and_then(|h| h.read(cx).state.buffer(&pending.buffer))
    else {
        return false;
    };
    held.entries.iter().any(|e| {
        e.line.id.as_deref() == Some(&pending.id)
            && e.line.buffer == pending.buffer
            && crate::state::is_message(e.line.kind)
            && e.line.reply_to.is_none()
    })
}

pub(super) fn deliver(board: &Irc, pending: Pending, found: bool, cx: &mut Context<Irc>) {
    dock::with_window(board, cx, move |board, window, cx| {
        let Some(request) = pending.reply.as_deref() else {
            return;
        };
        let buffer = &pending.buffer;
        if !current(board, buffer, request, cx) {
            return;
        }
        let Some(host) = board.dock.open.get(buffer) else {
            return;
        };
        let view = host.entity.read(cx);
        if !pending.id.is_empty() && view.reading_status(cx) {
            return;
        }
        if found && has_root(board, &pending, cx) {
            thread::reply(board, buffer, pending.id, window, cx);
        } else {
            if crate::compose::ask::agent(&view.roster, buffer).is_none() {
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "No thread or agent is available for this request.",
                )));
                return;
            }
            let inserted = host.entity.update(cx, |view, cx| {
                view.ask_in_channel(&request.action.title, window, cx)
            });
            if !inserted {
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "Kept your existing channel draft. The question was not inserted.",
                )));
            } else if !pending.id.is_empty() {
                cx.emit(DashboardEvent::Toast(Toast::info(
                    "Original thread unavailable. Ask in channel instead.",
                )));
            }
        }
        if let Some(hub) = board.hub.as_ref() {
            hub.update(cx, |hub, cx| {
                hub.briefings.read(&request.fleet, &request.action);
                hub.briefings.save_receipts(cx);
                cx.notify();
            });
        }
    });
}
