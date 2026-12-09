//! Requests, progress notices and replies from the fixture ship `astra`,
//! for tests here and in the Channels Space.

use subspace_client_irc::{BufferKey, ConnectionStatus, Event, Line, LineKind, Member};

use super::fixtures::{at, channel, config, line, member, message, network_id};
use crate::state::IrcState;
use crate::thread_status::PROGRESS_TAG;

/// The fixture ship's account, as the server reports it: named after its
/// nick, as fleet servers require.
pub const SHIP: &str = "astra";

pub fn room() -> BufferKey {
    channel("#ops")
}

/// The ship `astra`, logged in to [`SHIP`].
pub fn ship() -> Member {
    let mut ship = member("astra", "+");
    ship.account = Some(SHIP.into());
    ship
}

/// Our request `id` to astra in `buffer`.
pub fn request(buffer: &BufferKey, id: &str, minute: i64) -> Line {
    let mut line = message(
        buffer,
        "subspace",
        &format!("astra: please handle {id}"),
        minute,
    );
    line.id = Some(id.into());
    line
}

/// Our request `id` in the thread of `root`.
pub fn follow_up(buffer: &BufferKey, id: &str, root: &str, minute: i64) -> Line {
    let mut line = request(buffer, id, minute);
    line.reply_to = Some(root.into());
    line
}

/// A tagged notice from `nick`, logged in to `account`, answering `request`.
pub fn notice_from(
    (nick, account): (&str, Option<&str>),
    buffer: &BufferKey,
    request: &str,
    value: &str,
    minute: i64,
) -> Line {
    let mut line = line(buffer, LineKind::Notice, nick, "Prose never read.", minute);
    line.id = Some(format!("{nick}-{request}-{minute}"));
    line.account = account.map(str::to_owned);
    line.reply_to = Some(request.into());
    line.client_tags.insert(PROGRESS_TAG.into(), value.into());
    line
}

/// The ship's progress notice on `request`.
pub fn progress(buffer: &BufferKey, request: &str, value: &str, minute: i64) -> Line {
    notice_from(("astra", Some(SHIP)), buffer, request, value, minute)
}

/// A visible message from astra; a reply to `request` when one is given.
// qual:test_helper
pub fn said(buffer: &BufferKey, request: Option<&str>, id: &str, minute: i64) -> Line {
    let mut line = message(buffer, "astra", "Visible text.", minute);
    line.id = Some(id.into());
    line.account = Some(SHIP.into());
    line.reply_to = request.map(str::to_owned);
    line
}

pub fn status_event(status: ConnectionStatus) -> Event {
    Event::Status {
        network: network_id(),
        status,
    }
}

pub fn connected() -> Event {
    status_event(ConnectionStatus::Connected {
        nick: "subspace".into(),
    })
}

/// Connected and in `#ops` with `members`, holding nothing yet.
pub fn joined(members: Vec<Member>) -> IrcState {
    let mut state = IrcState::new(&[config()], Vec::new());
    state.apply(connected(), at(0));
    state.apply(Event::Joined { buffer: room() }, at(0));
    state.apply(
        Event::Members {
            buffer: room(),
            members,
        },
        at(0),
    );
    state
}

/// When [`live`] lines arrive: after every fixture line's own minute.
const LIVE_MINUTE: i64 = 30;

pub fn live(state: &mut IrcState, lines: impl IntoIterator<Item = Line>) {
    for line in lines {
        state.apply(Event::Line(line), at(LIVE_MINUTE));
    }
}

/// `#ops` with the ship, holding our request `r1` to it and an ordinary
/// message `m1`.
// qual:test_helper
pub fn request_and_message() -> IrcState {
    let mut state = joined(vec![ship()]);
    let mut ordinary = message(&room(), "carol", "lunch?", 1);
    ordinary.id = Some("m1".into());
    live(&mut state, [request(&room(), "r1", 2), ordinary]);
    state
}
