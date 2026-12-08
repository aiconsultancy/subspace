//! Comms and request progress from several agents.

use subspace_client_irc::Event;

use crate::fixtures::{at, member};
use subspace_irc_core::test_support::requests::{
    joined, live, notice_from, progress, request, room, said, ship,
};

#[test]
fn a_multi_agent_request_folds_only_the_addressed_accounts() {
    let mut state = joined(vec![ship(), member("nova", "")]);
    let mut asked = request(&room(), "team", 1);
    asked.text =
        "[on behalf of Sam (Local Agent)] @astra @Nova @ASTRA please check the release".into();
    asked.own = true;
    live(&mut state, [asked]);
    let progress = [
        progress(&room(), "team", "tool", 2),
        notice_from(("nova", Some("nova")), &room(), "team", "completed", 3),
        notice_from(("nova", Some("NOVA")), &room(), "team", "reasoning", 4),
    ];
    for notice in progress {
        assert_eq!(state.apply(Event::Line(notice), at(30)), None);
    }
    let held = state.buffer(&room()).unwrap();
    assert_eq!(held.unread, 0);
    assert_eq!(held.folded.len(), 3);
    let states = crate::thread_status::statuses(held, Some(&(0..0)));
    let crate::thread_status::RequestStatus::Group(agents) = &states[&0] else {
        panic!("shared request must have grouped status");
    };
    assert_eq!(
        agents
            .iter()
            .map(|shown| (shown.agent.as_str(), shown.label))
            .collect::<Vec<_>>(),
        [("astra", "Using a tool"), ("nova", "Done")]
    );
    let mut comms = crate::comms::Inbox::default();
    comms.refresh(&state);
    assert!(comms.summaries().is_empty());
    assert_eq!(comms.unread(), (0, false));

    live(&mut state, [said(&room(), Some("team"), "answer", 5)]);
    comms.refresh(&state);
    assert_eq!(state.buffer(&room()).unwrap().unread, 1);
    assert_eq!(comms.unread(), (1, false));
    assert_eq!(comms.summaries()[0].preview, "Visible text.");
}
