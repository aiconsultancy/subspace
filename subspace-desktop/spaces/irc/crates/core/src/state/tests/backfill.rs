//! Lines that merge among the held ones: what was missed since the newest
//! stored line, the lines around one message, and lines restored from the
//! store.

use subspace_client_irc::{Event, Line, Target};

use super::state;
use crate::state::IrcState;
use crate::test_support::fixtures::{at, channel, message, network_id, query};

fn with_id(mut line: Line, id: &str) -> Line {
    line.id = Some(id.into());
    line
}

fn texts(state: &IrcState, buffer: &subspace_client_irc::BufferKey) -> Vec<String> {
    state
        .buffer(buffer)
        .map(|held| {
            held.entries
                .iter()
                .map(|entry| entry.line.text.clone())
                .collect()
        })
        .unwrap_or_default()
}

#[test]
fn missed_lines_go_in_time_order_once_each() {
    let mut state = state();
    let room = channel("#subspace");
    state.apply(
        Event::Line(with_id(message(&room, "alice", "one", 1), "a")),
        at(1),
    );
    state.apply(Event::Line(message(&room, "bob", "four", 4)), at(4));
    let missed = vec![
        with_id(message(&room, "alice", "one", 1), "a"),
        message(&room, "carol", "two", 2),
        message(&room, "carol", "two", 2),
        with_id(message(&room, "dave", "three", 3), "c"),
        // The held line without a msgid, sent again with one.
        with_id(message(&room, "bob", "four", 4), "d"),
    ];
    state.apply(
        Event::Backfill {
            buffer: room.clone(),
            lines: missed,
        },
        at(5),
    );
    assert_eq!(texts(&state, &room), ["one", "two", "three", "four"]);
    let held = state.buffer(&room).unwrap();
    let mut seqs: Vec<i64> = held.entries.iter().map(|entry| entry.seq).collect();
    seqs.sort_unstable();
    seqs.dedup();
    assert_eq!(seqs.len(), 4, "every line keeps its own identity");
}

#[test]
fn replayed_first_direct_message_adds_an_unread_conversation() {
    let mut state = state();
    let alice = query("alice");
    let line = with_id(
        message(&alice, "alice", "while you were away", 1),
        "offline",
    );

    assert!(state.apply(Event::Replayed(line.clone()), at(2)).is_none());
    assert!(state.apply(Event::Replayed(line), at(2)).is_none());
    assert_eq!(texts(&state, &alice), ["while you were away"]);
    assert_eq!(state.buffer(&alice).unwrap().unread, 1);
}

#[test]
fn restored_lines_count_nothing_and_skip_removed_buffers() {
    let mut state = state();
    let room = channel("#subspace");
    let carol = query("carol");
    state.restore(
        &room,
        vec![
            message(&room, "alice", "rocket launch at noon", 1),
            message(&room, "bob", "on it", 2),
        ],
    );
    state.restore(&carol, vec![message(&carol, "carol", "are you there?", 3)]);
    assert_eq!(texts(&state, &room), ["rocket launch at noon", "on it"]);
    let held = state.buffer(&room).unwrap();
    assert_eq!((held.unread, held.highlights), (0, 0));
    assert_eq!(state.attention_count(), 0);
    assert!(state.remove(&carol));
    state.restore(&carol, vec![message(&carol, "carol", "again", 4)]);
    assert!(state.buffer(&carol).is_none());
    let elsewhere = subspace_client_irc::BufferKey {
        network: subspace_client_irc::NetworkId("elsewhere".into()),
        target: Target::Channel("#x".into()),
    };
    state.restore(&elsewhere, vec![message(&elsewhere, "x", "x", 1)]);
    assert!(state.buffer(&elsewhere).is_none());
}

#[test]
fn anchors_name_each_buffers_newest_message() {
    let mut state = state();
    let room = channel("#subspace");
    state.restore(
        &room,
        vec![
            message(&room, "alice", "first", 1),
            with_id(message(&room, "bob", "newest", 2), "n"),
        ],
    );
    let anchors = state.anchors(&network_id());
    assert_eq!(anchors.len(), 1);
    assert_eq!(anchors[0].target, Target::Channel("#subspace".into()));
    assert_eq!(anchors[0].id.as_deref(), Some("n"));
    assert_eq!(anchors[0].time, at(2));
}

#[test]
fn a_replayed_copy_of_a_restored_line_is_not_added_again() {
    let mut state = state();
    let room = channel("#subspace");
    state.restore(&room, vec![message(&room, "alice", "hello", 1)]);
    state.apply(Event::Replayed(message(&room, "alice", "hello", 1)), at(5));
    assert_eq!(texts(&state, &room), ["hello"]);
}

#[test]
fn evicted_line_leaves_seen_index_and_refcount_preserves_shared_fallback() {
    let mut state = state();
    let room = channel("#subspace");
    // Two distinct msgids with identical fallback (time, sender, text):
    // evicting the first must still keep the second recognised.
    let first = with_id(message(&room, "alice", "same", 0), "id-a");
    let second = with_id(message(&room, "alice", "same", 0), "id-b");
    state.apply(Event::Line(first.clone()), at(0));
    state.apply(Event::Line(second), at(0));
    for n in 1..crate::state::LINE_CAP {
        let line = with_id(
            message(&room, "bob", &format!("m-{n}"), n as i64),
            &format!("m-{n}"),
        );
        state.apply(Event::Line(line), at(n as i64));
    }
    // Buffer is at LINE_CAP + 1 -> first was evicted, second is still held.
    assert_eq!(
        state.buffer(&room).unwrap().entries.len(),
        crate::state::LINE_CAP
    );
    // An anonymous line matching "same" at t=0 is still known via second.
    let seqs_before: Vec<i64> = state
        .buffer(&room)
        .unwrap()
        .entries
        .iter()
        .map(|entry| entry.seq)
        .collect();
    state.apply(Event::Line(message(&room, "alice", "same", 0)), at(9999));
    let seqs_after: Vec<i64> = state
        .buffer(&room)
        .unwrap()
        .entries
        .iter()
        .map(|entry| entry.seq)
        .collect();
    assert_eq!(
        seqs_before, seqs_after,
        "duplicate replay must not evict or append"
    );
    // Evict second as well; now first (id-a) can be re-accepted.
    let extra = with_id(message(&room, "bob", "push-out", 5000), "push-out");
    state.apply(Event::Line(extra), at(5000));
    state.apply(Event::Line(first), at(5001));
    assert_eq!(
        state
            .buffer(&room)
            .unwrap()
            .entries
            .back()
            .unwrap()
            .line
            .id
            .as_deref(),
        Some("id-a")
    );
}

#[test]
fn large_backfill_merges_linearly_and_preserves_same_timestamp_order() {
    let mut state = state();
    let room = channel("#subspace");
    for i in 0..500_i64 {
        let t = i * 2;
        state.apply(
            Event::Line(with_id(
                message(&room, "alice", &format!("held-{t}"), t),
                &format!("h-{t}"),
            )),
            at(t),
        );
    }
    let mut incoming = Vec::with_capacity(600);
    // Interleaved odd timestamps plus two same-timestamp lines at t=10.
    for i in (0..500_i64).rev() {
        let t = i * 2 + 1;
        incoming.push(with_id(
            message(&room, "bob", &format!("fill-{t}"), t),
            &format!("f-{t}"),
        ));
    }
    incoming.push(with_id(message(&room, "carol", "tie-1", 10), "tie-1"));
    incoming.push(with_id(message(&room, "carol", "tie-2", 10), "tie-2"));
    state.apply(
        Event::Backfill {
            buffer: room.clone(),
            lines: incoming,
        },
        at(2000),
    );
    let held = state.buffer(&room).unwrap();
    assert_eq!(held.entries.len(), 1002);
    assert!(
        held.entries
            .iter()
            .zip(held.entries.iter().skip(1))
            .all(|(a, b)| a.line.time <= b.line.time),
        "merged entries must be in non-decreasing time order"
    );
    let at_ten: Vec<&str> = held
        .entries
        .iter()
        .filter(|entry| entry.line.time == at(10))
        .map(|entry| entry.line.text.as_str())
        .collect();
    assert_eq!(at_ten, ["held-10", "tie-1", "tie-2"]);
}

#[test]
fn buffer_partial_eq_ignores_seen_index_cache() {
    let mut state = state();
    let room = channel("#subspace");
    state.apply(
        Event::Line(with_id(message(&room, "alice", "hello", 1), "m1")),
        at(1),
    );
    let actual = state.buffer(&room).unwrap().clone();
    let manual = crate::state::Buffer {
        entries: actual.entries.clone(),
        unread: actual.unread,
        unread_entries: actual.unread_entries.clone(),
        ..crate::state::Buffer::default()
    };
    assert_eq!(actual, manual);
}
