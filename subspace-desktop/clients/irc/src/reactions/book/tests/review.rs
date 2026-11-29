//! Cases from the client layer's review: identity after nick changes and
//! case mapping changes, live against history at the same time, and
//! backdating across a known removal.

use std::collections::BTreeMap;

use super::super::ReactionBook;
use super::{apply_all, at, reaction, removed, renamed, room, shown};
use crate::model::{BufferKey, Casemapping, Event, Line, LineKind, Target};

/// When each person in the first reaction on `m1` reacted.
fn first_group_times(book: &ReactionBook) -> Vec<chrono::DateTime<chrono::Utc>> {
    book.reactions(&room(), "m1")[0]
        .reactors
        .iter()
        .map(|reactor| reactor.time)
        .collect()
}

#[test]
fn after_an_accountless_rename_the_current_holder_of_the_nick_is_matched() {
    let mut book = ReactionBook::new();
    apply_all(
        &mut book,
        &[
            reaction("m1", "👍", "robert", 1),
            reaction("m1", "👍", "bob", 2),
        ],
    );
    book.observe(&renamed("bob", "robert", None));
    book.apply(&removed(reaction("m1", "👍", "robert", 3)));
    assert_eq!(
        first_group_times(&book),
        [at(1)],
        "the removal takes the reaction of the person who now holds the nick"
    );
}

#[test]
fn nicks_compare_under_the_current_case_mapping() {
    let mut book = ReactionBook::new();
    book.apply(&reaction("m1", "👍", "[x]", 1));
    let mut later = removed(reaction("m1", "👍", "{x}", 2));
    later.casemapping = Casemapping::Rfc1459;
    book.apply(&later);
    assert!(
        shown(&book, "m1").is_empty(),
        "under RFC 1459 the two spellings are one person"
    );
}

#[test]
fn a_history_operation_never_overrides_a_live_one_at_the_same_time() {
    let mut book = ReactionBook::new();
    book.apply(&reaction("m1", "👍", "alice", 5));
    let mut replayed = removed(reaction("m1", "👍", "alice", 5));
    replayed.history = true;
    book.apply(&replayed);
    assert_eq!(shown(&book, "m1"), ["👍:alice"], "the live addition stands");
    book.apply(&removed(reaction("m1", "👍", "alice", 5)));
    assert!(
        shown(&book, "m1").is_empty(),
        "a live operation at the same time still counts"
    );
}

#[test]
fn an_old_addition_never_backdates_across_a_known_removal() {
    let mut book = ReactionBook::new();
    apply_all(
        &mut book,
        &[
            reaction("m1", "👍", "alice", 1),
            reaction("m1", "👍", "bob", 2),
            removed(reaction("m1", "👍", "alice", 3)),
            reaction("m1", "👍", "alice", 5),
        ],
    );
    let mut replayed = reaction("m1", "👍", "alice", 1);
    replayed.history = true;
    book.apply(&replayed);
    assert_eq!(
        shown(&book, "m1"),
        ["👍:bob,alice"],
        "alice's place is her re-addition at 5"
    );
}

fn line(buffer: BufferKey, id: &str) -> Line {
    Line {
        buffer,
        id: Some(id.into()),
        reply_to: None,
        client_tags: BTreeMap::new(),
        time: at(0),
        kind: LineKind::Privmsg,
        from: Some("alice".into()),
        account: None,
        text: "hello".into(),
        highlight: false,
        own: false,
        sent_here: false,
    }
}

#[test]
fn forgetting_a_conversation_drops_its_reactions() {
    let mut book = ReactionBook::new();
    let mut elsewhere = reaction("m1", "👍", "alice", 1);
    elsewhere.buffer.target = Target::Channel("#d".into());
    apply_all(
        &mut book,
        &[reaction("m1", "👍", "alice", 1), elsewhere.clone()],
    );
    book.observe(&Event::Line(line(room(), "m1")));
    assert_eq!(book.reacted_messages(&room()), ["m1"]);
    book.forget(&room());
    assert!(book.reacted_messages(&room()).is_empty());
    assert!(shown(&book, "m1").is_empty());
    assert_eq!(book.reactions(&elsewhere.buffer, "m1").len(), 1);
    assert_eq!(book.len(), 1);
}

pub(super) fn history(buffer: BufferKey, ids: &[&str]) -> Event {
    Event::History {
        lines: ids.iter().map(|id| line(buffer.clone(), id)).collect(),
        buffer,
        complete: false,
    }
}

#[test]
fn reacted_messages_lists_only_this_conversation_s_shown_ones() {
    let mut book = ReactionBook::new();
    let mut before = reaction("a0", "👍", "alice", 1);
    before.buffer.target = Target::Channel("#a".into());
    let mut after = reaction("z9", "👍", "alice", 1);
    after.buffer.target = Target::Channel("#zz".into());
    apply_all(
        &mut book,
        &[
            before,
            after,
            reaction("m1", "👍", "alice", 1),
            reaction("m2", "🎉", "bob", 1),
            removed(reaction("m2", "🎉", "bob", 2)),
        ],
    );
    assert_eq!(
        book.reacted_messages(&room()),
        ["m1"],
        "a message only remembering a removal shows nothing"
    );
}

#[test]
fn a_second_rename_moves_only_the_nick_s_current_holder() {
    let mut book = ReactionBook::new();
    // Robert reacted as robert, then left; Bob later took the nick.
    apply_all(
        &mut book,
        &[
            reaction("m1", "👍", "robert", 1),
            reaction("m1", "🎉", "bob", 2),
        ],
    );
    book.rename(&super::network(), "bob", "robert", None);
    book.rename(&super::network(), "robert", "charlie", None);
    assert_eq!(
        shown(&book, "m1"),
        ["👍:robert", "🎉:charlie"],
        "the earlier robert keeps his reaction"
    );
    // charlie's removal takes only Bob's.
    book.apply(&removed(reaction("m1", "👍", "charlie", 3)));
    assert_eq!(shown(&book, "m1"), ["👍:robert", "🎉:charlie"]);
}

#[test]
fn a_removal_learned_late_moves_a_backdated_place_after_it() {
    let mut book = ReactionBook::new();
    let mut replayed = reaction("m1", "👍", "alice", 1);
    replayed.history = true;
    let mut gone = removed(reaction("m1", "👍", "alice", 3));
    gone.history = true;
    apply_all(
        &mut book,
        &[reaction("m1", "👍", "alice", 5), replayed, gone],
    );
    let summary = book.reactions(&room(), "m1");
    assert_eq!(
        summary[0].reactors[0].time,
        at(5),
        "shown from the addition after the removal"
    );
}

#[test]
fn a_new_holder_of_a_nick_never_merges_into_the_previous_holder_s_reaction() {
    let mut book = ReactionBook::new();
    // Robert reacts and leaves; Bob takes the nick and reacts too.
    book.apply(&reaction("m1", "👍", "robert", 1));
    book.observe(&renamed("bob", "robert", None));
    book.apply(&reaction("m1", "👍", "robert", 2));
    assert_eq!(
        book.reactions(&room(), "m1")[0].count(),
        2,
        "two people, each counted"
    );
    // The new holder takes back only their own reaction.
    book.apply(&removed(reaction("m1", "👍", "robert", 3)));
    assert_eq!(
        first_group_times(&book),
        [at(1)],
        "the earlier holder's reaction stays"
    );
}

#[test]
fn a_rename_reported_once_per_shared_channel_moves_its_reactions_once() {
    let mut book = ReactionBook::new();
    book.apply(&reaction("m1", "👍", "bob", 1));
    // Bob shares two channels with us: the client reports his rename twice.
    book.observe(&renamed("bob", "robert", None));
    book.observe(&renamed("bob", "robert", None));
    book.observe(&renamed("robert", "charlie", None));
    assert_eq!(
        shown(&book, "m1"),
        ["👍:charlie"],
        "his reaction follows him to his next nick"
    );
}

#[test]
fn only_a_change_moves_a_conversation_s_revision() {
    let mut book = ReactionBook::new();
    assert!(book.apply(&reaction("m1", "👍", "bob", 2)));
    let after = book.revision(&room());
    assert!(after > 0);
    assert!(!book.apply(&reaction("m1", "👍", "bob", 2)), "a repeat");
    assert!(
        !book.apply(&removed(reaction("m1", "👍", "bob", 1))),
        "an older removal"
    );
    assert_eq!(book.revision(&room()), after);
    let other = BufferKey {
        network: room().network,
        target: Target::Channel("#d".into()),
    };
    let elsewhere = crate::test_support::reaction(other.clone(), "m2", "🎉", "bob");
    assert!(book.apply(&elsewhere));
    assert_eq!(
        book.revision(&room()),
        after,
        "another conversation's change"
    );
    book.observe(&renamed("bob", "robert", None));
    assert!(
        book.revision(&room()) > after,
        "a rename moves what it shows"
    );
}

#[test]
fn the_same_rename_made_again_by_a_new_holder_takes_a_new_stamp() {
    let mut book = ReactionBook::new();
    // Bob reacts, becomes Robert, and leaves.
    book.apply(&reaction("m1", "👍", "bob", 1));
    book.observe(&renamed("bob", "robert", None));
    book.observe(&renamed("bob", "robert", None));
    book.observe(&Event::Line(line(room(), "quit")));
    // Someone else, Bob now, makes the same rename and reacts.
    book.observe(&renamed("bob", "robert", None));
    book.apply(&reaction("m1", "👍", "robert", 2));
    assert_eq!(
        book.reactions(&room(), "m1")[0].count(),
        2,
        "two people under one nick, each counted"
    );
}

#[test]
fn a_conversation_the_book_no_longer_holds_drops_its_revision() {
    let mut book = ReactionBook::new();
    assert!(book.apply(&reaction("m1", "👍", "bob", 1)));
    let held = book.revision(&room());
    assert!(held > 0);
    // Reactions on messages in many short-lived conversations, more than
    // the book keeps: the first conversation's message is dropped too.
    for n in 0..300 {
        let elsewhere = BufferKey {
            network: room().network,
            target: Target::Channel(format!("#short-{n}")),
        };
        let lone = crate::test_support::reaction(elsewhere, "m", "🎉", "bob");
        book.apply(&lone);
    }
    assert!(
        book.revisions.len() <= super::super::MAX_UNSEEN_MESSAGES,
        "bounded by what the book holds: {}",
        book.revisions.len()
    );
    assert_eq!(
        book.revision(&room()),
        0,
        "dropped, which still differs from what a view last read"
    );
    assert_ne!(held, 0);
}
