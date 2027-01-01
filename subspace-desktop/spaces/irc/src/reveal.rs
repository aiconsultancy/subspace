//! Opening a stored message from search: its buffer's panel, scrolled to the
//! line and selected. A line the buffer does not hold, such as one older than
//! what was restored, is asked for around its time first.

use gpui_kit::Context;
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::full_text::{Hit, ReadPermit};
use subspace_framework::dashboard::{DashboardEvent, Toast, full_text_service};

use crate::{Irc, store, view};

const GONE: &str = "This message is no longer on the server.";
const JOIN_REFUSED: &str = "Could not join the linked thread's channel.";

mod held;
mod request;
mod thread_link;

use held::settled;
pub(crate) use request::reply;
pub(crate) use thread_link::open_thread;
use thread_link::{open_retained_replies, request_thread};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Loading {
    Join,
    Queued,
    History,
}

/// A search result waiting for its line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Pending {
    pub buffer: BufferKey,
    pub id: String,
    /// Thread links name the IRC message ID. Search names the stored record.
    pub thread: bool,
    reply: Option<Box<crate::hub::attention::Request>>,
    open_after_load: bool,
    loading: Loading,
}

/// Opens `hit` when it is a valid, current IRC record of this app.
pub(crate) fn open(board: &mut Irc, hit: &Hit, permit: &ReadPermit, cx: &mut Context<Irc>) {
    let Some(navigation) = checked(hit, permit, cx) else {
        return;
    };
    let Some(hub) = board.hub.clone() else {
        return;
    };
    let buffer = navigation.buffer();
    let held = hub.update(cx, |hub, cx| {
        let held = hub.state.hold(&buffer);
        cx.notify();
        held
    });
    if !held {
        return;
    }
    board.active = true;
    view::sync(board, cx);
    view::reveal(board, &buffer, cx);
    board.reveal = Some(Pending {
        buffer,
        id: hit.document.id.clone(),
        thread: false,
        reply: None,
        open_after_load: false,
        loading: Loading::History,
    });
    if !settled(board, cx) {
        hub.update(cx, |hub, _| hub.load_around(&navigation));
    }
}

/// The navigation of `hit`, when its permit holds and it is this app's IRC
/// record.
fn checked(hit: &Hit, permit: &ReadPermit, cx: &Context<Irc>) -> Option<store::Navigation> {
    let service = full_text_service(cx)?;
    let ours = permit.valid()
        && hit.target.scope.board == crate::ID
        && hit.target.scope.app == service.app_id()
        && hit.target.id == hit.document.id;
    ours.then(|| store::navigation(&hit.document)).flatten()
}

/// After the hub changed: scrolls to the waiting line once it is held, or
/// says it is gone once the server answered without it.
pub(crate) fn settle(board: &mut Irc, cx: &mut Context<Irc>) {
    let Some(pending) = board.reveal.clone() else {
        return;
    };
    let Some(hub) = board.hub.clone() else {
        return;
    };
    let held = hub.read(cx);
    let connected = crate::listing::connected(&held.state, &pending.buffer.network);
    if waiting_to_join(&pending, &held.state) {
        if !connected {
            finish(board, &pending, cx);
        }
        return;
    }
    if settled(board, cx) {
        return;
    }
    if hub.read(cx).recall.awaiting(&pending.buffer) {
        return;
    }
    if pending.loading != Loading::History && connected {
        if let Some(waiting) = board.reveal.as_mut() {
            waiting.loading = Loading::History;
        }
        hub.update(cx, |hub, _| request_thread(hub, &pending));
        return;
    }
    finish(board, &pending, cx);
}

fn waiting_to_join(pending: &Pending, state: &crate::state::IrcState) -> bool {
    pending.loading == Loading::Join
        && !state
            .buffer(&pending.buffer)
            .is_some_and(|held| held.joined)
}

fn finish(board: &mut Irc, pending: &Pending, cx: &mut Context<Irc>) {
    board.reveal = None;
    if pending.reply.is_some() {
        request::deliver(board, pending.clone(), false, cx);
        return;
    }
    if pending.loading != Loading::Join
        && pending.thread
        && open_retained_replies(board, pending, cx)
    {
        return;
    }
    let message = if pending.loading == Loading::Join {
        JOIN_REFUSED
    } else {
        GONE
    };
    cx.emit(DashboardEvent::Toast(Toast::info(message)));
}
