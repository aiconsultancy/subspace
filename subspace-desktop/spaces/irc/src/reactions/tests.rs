//! Stop eligibility and how reaction values show.

use subspace_client_irc::{BufferKey, Target};

use super::stop::{AgentMessage, Sources, Stops, stops};
use crate::fixtures::network_id;
use crate::fleet::Roster;
use crate::fleet::tests::{agent as roster_agent, fleet};
use crate::state::IrcState;
use crate::thread_status::statuses;
use subspace_irc_core::test_support::requests::{
    live, progress, request_and_message as ops, room, said,
};

/// A roster whose fleet has the agent `astra`.
fn astra() -> Roster {
    let aurora = fleet(
        "aurora",
        vec![roster_agent(
            "astra",
            "captain",
            Some("astra"),
            Some("Astra"),
        )],
    );
    Roster::new([&aurora])
}

/// The stops `buffer` shows with `roster`, its status lines current
/// unless `stale`.
fn found(state: &IrcState, buffer: &BufferKey, roster: &Roster, stale: bool) -> Stops {
    let held = state.buffer(&room()).expect("held");
    let connected = (!stale).then_some(&(0..0));
    stops(&Sources {
        buffer,
        held,
        statuses: &statuses(held, connected),
        roster,
    })
}

fn agent(state: &IrcState, buffer: &BufferKey, id: &str) -> Option<AgentMessage> {
    let seq = state
        .buffer(&room())
        .and_then(|held| {
            held.entries
                .iter()
                .find(|entry| entry.line.id.as_deref() == Some(id))
        })
        .expect("entry")
        .seq;
    found(state, buffer, &astra(), false).remove(&seq)
}

#[test]
fn the_stop_group_needs_a_running_request_to_a_verified_agent() {
    let mut state = ops();
    assert_eq!(agent(&state, &room(), "r1"), None, "no trusted status yet");
    live(&mut state, [progress(&room(), "r1", "tool", 3)]);
    let running = Some(AgentMessage {
        ship: "astra".into(),
        running: true,
    });
    assert_eq!(agent(&state, &room(), "r1"), running, "the request itself");
    assert_eq!(agent(&state, &room(), "m1"), None, "an ordinary message");
    live(&mut state, [said(&room(), Some("r1"), "a1", 4)]);
    assert_eq!(agent(&state, &room(), "a1"), running, "the agent's reply");
    let mut impostor = said(&room(), Some("r1"), "x1", 5);
    impostor.account = None;
    live(&mut state, [impostor]);
    assert_eq!(
        agent(&state, &room(), "x1"),
        None,
        "an unverified nick is not the agent"
    );
    live(&mut state, [progress(&room(), "r1", "completed", 6)]);
    assert_eq!(
        agent(&state, &room(), "r1").map(|agent| agent.running),
        Some(false),
        "settled agent messages cannot send Stop"
    );
}

#[test]
fn a_stale_status_offers_no_stop() {
    let mut state = ops();
    live(&mut state, [progress(&room(), "r1", "tool", 3)]);
    let found = found(&state, &room(), &astra(), true);
    assert!(
        found.values().all(|agent| !agent.running),
        "not connected: stale"
    );
}

#[test]
fn private_conversations_never_offer_a_stop() {
    let query = BufferKey {
        network: network_id(),
        target: Target::Query("astra".into()),
    };
    let mut state = ops();
    live(&mut state, [progress(&room(), "r1", "tool", 3)]);
    assert_eq!(agent(&state, &query, "r1"), None);
}

#[test]
fn a_nick_not_on_the_roster_is_never_offered_a_stop() {
    let mut state = ops();
    live(&mut state, [progress(&room(), "r1", "tool", 3)]);
    let nobody = Roster::default();
    assert!(
        found(&state, &room(), &nobody, false).is_empty(),
        "a person posting an agent-style marker gets no Stop action"
    );
    assert!(!found(&state, &room(), &astra(), false).is_empty());
}

#[test]
fn reaction_values_are_cleaned_for_display() {
    use crate::transcript::reactions::shown_value;
    assert_eq!(shown_value("\u{1F6D1} from you"), "\u{1F6D1}fromyou");
    assert_eq!(shown_value("\u{202E}uoy morf\u{200B}"), "uoymorf");
    assert_eq!(shown_value("a\u{0007}b\u{2066}c"), "abc");
    let family = "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}";
    assert_eq!(
        shown_value(family),
        family,
        "emoji sequences keep their joiner"
    );
    assert_eq!(shown_value("\u{2764}\u{FE0F}"), "\u{2764}\u{FE0F}");
}
