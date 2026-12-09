//! The reactions as kept, and the reaction choices.

use subspace_client_irc::reactions::ReactionSummary;
use subspace_client_irc::test_support;
use subspace_client_irc::{BufferKey, Event, ReactionError, Update};

use super::choices::choices;
use super::{Reactions, refusal_text};
use crate::state::IrcState;
use crate::test_support::fixtures::{channel, network_id};
use crate::test_support::requests::{request_and_message as ops, room};

fn reaction(buffer: &BufferKey, msgid: &str, value: &str, nick: &str) -> Update {
    let mut reaction = test_support::reaction(buffer.clone(), msgid, value, nick);
    reaction.own = nick == "subspace";
    Update::Reaction(reaction)
}

fn support(supported: bool) -> Update {
    Update::ReactionSupport {
        network: network_id(),
        supported,
    }
}

/// Whether `state` holds the message a reaction names.
fn held_in(state: &IrcState, update: &Update) -> bool {
    match update {
        Update::Reaction(reaction) => state.buffer(&reaction.buffer).is_some_and(|held| {
            held.entries
                .iter()
                .any(|entry| entry.line.id.as_deref() == Some(&reaction.msgid))
        }),
        _ => false,
    }
}

fn shown(reactions: &Reactions, state: &IrcState) -> Vec<(String, usize, bool)> {
    let held = state.buffer(&room()).expect("held");
    reactions
        .shown(&room(), held)
        .values()
        .flatten()
        .map(|summary| (summary.reaction.clone(), summary.count(), summary.mine()))
        .collect()
}

#[test]
fn reactions_show_on_held_messages_and_go_with_their_conversation() {
    let state = ops();
    let mut reactions = Reactions::default();
    for update in [
        reaction(&room(), "m1", "👍", "carol"),
        reaction(&room(), "m1", "👍", "subspace"),
        reaction(&room(), "m1", "🎉", "dave"),
        reaction(&room(), "unloaded", "👀", "dave"),
    ] {
        let held = held_in(&state, &update);
        assert!(reactions.update(update, held));
    }
    assert_eq!(
        shown(&reactions, &state),
        [("👍".into(), 2, true), ("🎉".into(), 1, false)],
        "in the book's order; a message not held shows nothing"
    );
    reactions.forget(&room());
    assert!(shown(&reactions, &state).is_empty());
}

#[test]
fn support_follows_the_client_and_keeps_known_reactions() {
    let state = ops();
    let mut reactions = Reactions::default();
    assert!(!reactions.supported(&network_id()), "off until reported");
    assert!(reactions.update(support(true), false));
    assert!(!reactions.update(support(true), false), "no change");
    reactions.update(reaction(&room(), "m1", "👍", "carol"), false);
    assert!(reactions.update(support(false), false));
    assert!(!reactions.supported(&network_id()));
    assert_eq!(shown(&reactions, &state).len(), 1, "known reactions stay");
}

#[test]
fn refusals_are_kept_per_conversation_with_a_serial() {
    let mut reactions = Reactions::default();
    let refused = |error| Update::ReactionRefused {
        buffer: room(),
        msgid: "m1".into(),
        error,
    };
    reactions.update(refused(ReactionError::NotConnected), false);
    reactions.update(refused(ReactionError::ConnectionLost), false);
    let refusal = reactions.refusal(&room()).expect("refused");
    assert_eq!(refusal.serial, 2);
    assert_eq!(refusal.error, ReactionError::ConnectionLost);
    assert!(reactions.refusal(&channel("#other")).is_none());
    assert_eq!(
        refusal_text(&ReactionError::NotConnected),
        "Reaction not sent: not connected."
    );
}

#[test]
fn nick_changes_seen_as_events_follow_reactions() {
    let state = ops();
    let mut reactions = Reactions::default();
    reactions.update(reaction(&room(), "m1", "👍", "carol"), false);
    let renamed = crate::test_support::fixtures::member("caz", "");
    reactions.observe(&Event::MemberChanged {
        buffer: room(),
        old_nick: "carol".into(),
        member: renamed,
    });
    let held = state.buffer(&room()).expect("held");
    let summary: Vec<ReactionSummary> = reactions
        .shown(&room(), held)
        .into_values()
        .flatten()
        .collect();
    assert_eq!(summary[0].reactors[0].nick, "caz");
}

#[test]
fn choices_offer_thank_you_and_keep_stop_out_of_the_reaction_menu() {
    let choices = choices(&[]);
    assert!(choices.iter().any(|choice| choice.name == "Thank you"));
    assert!(choices.iter().all(|choice| {
        !subspace_client_irc::reactions::agent_stop::is_agent_stop_reaction(&choice.reaction)
    }));
}

#[test]
fn a_ticked_choice_takes_back_our_exact_values() {
    use subspace_client_irc::reactions::{ReactionSummary, Reactor};
    let ours = |reaction: &str| ReactionSummary {
        reaction: reaction.to_owned(),
        reactors: vec![Reactor {
            nick: "subspace".into(),
            account: None,
            own: true,
            time: crate::test_support::fixtures::at(1),
        }],
        stops_agent: false,
    };
    let summaries = [ours("\u{2764}"), ours("\u{2764}\u{FE0F}")];
    let heart = choices(&summaries)[1].clone();
    assert_eq!(heart.name, "Heart");
    assert_eq!(
        heart.sends(),
        [
            ("\u{2764}".to_owned(), false),
            ("\u{2764}\u{FE0F}".to_owned(), false)
        ],
        "each variant we made goes"
    );
    let thumbs = choices(&summaries)[0].clone();
    assert_eq!(thumbs.sends(), [("\u{1F44D}".to_owned(), true)]);
}

#[test]
fn a_discarded_reaction_changes_nothing_and_another_conversation_keeps_its_revision() {
    let state = ops();
    let mut reactions = Reactions::default();
    let first = reaction(&room(), "m1", "👍", "carol");
    let held = held_in(&state, &first);
    assert!(reactions.update(first.clone(), held));
    let revision = reactions.revision(&room());
    assert!(
        !reactions.update(first, held),
        "a repeat, as a history page brings, is discarded"
    );
    let elsewhere = channel("#elsewhere");
    assert!(reactions.update(reaction(&elsewhere, "e1", "🎉", "dave"), false));
    assert_eq!(
        reactions.revision(&room()),
        revision,
        "#ops shows the same, so it reads nothing again"
    );
    assert!(reactions.revision(&elsewhere) > revision);
}
