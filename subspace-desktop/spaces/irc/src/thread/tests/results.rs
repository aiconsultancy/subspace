//! A gateway result refines progress without contributing a reply.

use super::{reply_ids, thread};
use crate::thread::StepKind;
use crate::thread_status::{Outcome, Stage};
use subspace_irc_core::test_support::requests::{
    joined, live, progress, request, room, said, ship,
};

#[test]
fn a_delayed_reply_stays_pending_until_delivery() {
    let mut state = joined(vec![ship()]);
    let mut delayed = progress(&room(), "first", "reply", 3);
    delayed
        .client_tags
        .insert(subspace_client_irc::RESULT_TAG.into(), "delayed".into());
    live(&mut state, [request(&room(), "first", 1), delayed]);
    let found = thread(&state, "first").unwrap();
    assert_eq!(found.reply_count, 0);
    let steps = found.timeline.unwrap().steps;
    assert_eq!(steps[0].kind, StepKind::Stage(Stage::Delayed));
    assert_eq!(steps[0].took, None);

    live(
        &mut state,
        [
            said(&room(), Some("first"), "answer", 4),
            progress(&room(), "first", "completed", 5),
        ],
    );
    let found = thread(&state, "first").unwrap();
    assert_eq!(reply_ids(&found), ["answer"]);
    assert_eq!(
        found.timeline.unwrap().steps[1].kind,
        StepKind::Ended(Some(Outcome::Completed))
    );
}

#[test]
fn a_no_output_ending_is_quiet_and_does_not_count_as_a_reply() {
    let mut state = joined(vec![ship()]);
    let mut ask = request(&room(), "first", 1);
    ask.text = "On behalf of Test Person (GPT-6): astra, please help".into();
    let mut end = progress(&room(), "first", "completed", 3);
    end.client_tags
        .insert(subspace_client_irc::RESULT_TAG.into(), "no-output".into());
    live(
        &mut state,
        [ask, progress(&room(), "first", "tool", 2), end],
    );
    let found = thread(&state, "first").unwrap();
    assert_eq!(found.reply_count, 0);
    let steps = found.timeline.unwrap().steps;
    assert_eq!(steps[1].kind, StepKind::Ended(Some(Outcome::NoOutput)));
    live(&mut state, [said(&room(), Some("first"), "answer", 4)]);
    assert_eq!(reply_ids(&thread(&state, "first").unwrap()), ["answer"]);
}
