use chrono::{DateTime, Utc};
use subspace_client_irc::BufferKey;

use super::{Settled, Shown, statuses};
use crate::state::IrcState;
use crate::test_support::fixtures::network_id;
use crate::test_support::requests::{
    connected, follow_up, joined, live, notice_from, progress, request, room, said, ship,
    status_event,
};

mod accounts;
mod endings;
mod lifecycle;
mod markers;
mod retention;
mod settled;
mod trust;

/// What a running line says: who, what and whether it is stale.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Seen {
    agent: String,
    label: &'static str,
    stale: Option<DateTime<Utc>>,
}

/// The running status line under `request` in `buffer`, as the transcript
/// shows it; `None` once it settled.
fn status(state: &IrcState, buffer: &BufferKey, request: &str) -> Option<Seen> {
    shown_line(state, buffer, request)
        .filter(|shown| shown.settled.is_none())
        .map(|shown| Seen {
            agent: shown.agent,
            label: shown.label,
            stale: shown.stale,
        })
}

/// How `request` in the room settled, once it ended.
fn settled(state: &IrcState, request: &str) -> Option<Settled> {
    shown_line(state, &room(), request).and_then(|shown| shown.settled)
}

/// The whole status line under `request` in `buffer`, running or settled.
fn shown_line(state: &IrcState, buffer: &BufferKey, request: &str) -> Option<Shown> {
    let held = state.buffer(buffer)?;
    let connected = state
        .network(&network_id())
        .and_then(|network| network.held_at_connect.clone());
    let seq = held
        .entries
        .iter()
        .find(|entry| entry.line.id.as_deref() == Some(request))?
        .seq;
    match statuses(held, connected.as_ref()).get(&seq)? {
        super::RequestStatus::Single(shown) => Some(shown.clone()),
        super::RequestStatus::Group(_) => None,
    }
}

/// The running line's label under `request`; `None` once it settled.
fn label(state: &IrcState, request: &str) -> Option<&'static str> {
    status(state, &room(), request).map(|shown| shown.label)
}

/// Whether the line with message ID `id` in `buffer` is folded.
fn is_folded(state: &IrcState, buffer: &BufferKey, id: &str) -> bool {
    state.buffer(buffer).is_some_and(|held| {
        held.entries
            .iter()
            .any(|entry| entry.line.id.as_deref() == Some(id) && held.folded.contains(&entry.seq))
    })
}

fn shown(label: &'static str, stale: Option<DateTime<Utc>>) -> Seen {
    Seen {
        agent: "astra".into(),
        label,
        stale,
    }
}
