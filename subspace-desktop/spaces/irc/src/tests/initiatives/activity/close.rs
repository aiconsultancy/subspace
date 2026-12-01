//! The turns close when the inspector hides, shows another tab, or the
//! ship leaves the live fleet, and stay closed when it comes back.

use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use subspace_client_fleet::{Error, FleetState, Link};

use super::super::super::remove::settle;
use super::super::fleet::ship;
use super::super::live::{live, set_fleet};
use super::{is_open, opened};

#[gpui_kit::test]
fn hiding_the_inspector_or_another_tab_closes_the_turns(cx: &mut TestAppContext) {
    let (board, cx) = opened(cx);
    assert!(is_open(&board, cx));
    cx.update(|window, cx| window.click(("workspace-inspector-tab", 2usize), cx));
    settle(cx);
    assert!(!is_open(&board, cx), "the People tab");
    cx.update(|window, cx| window.click(("workspace-inspector-tab", 0usize), cx));
    settle(cx);
    cx.update(|window, cx| window.click("irc-inspector-activity", cx));
    settle(cx);
    assert!(is_open(&board, cx));
    board.update(cx, crate::dock::toggle_members);
    settle(cx);
    assert!(!is_open(&board, cx), "hidden");
    board.update(cx, crate::dock::toggle_members);
    settle(cx);
    assert!(!is_open(&board, cx), "shown again, the ship's card");
}

#[gpui_kit::test]
fn the_turns_close_once_the_ship_leaves_the_live_fleet(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    set_fleet(&hub, live(), cx);
    cx.update(|window, cx| window.click("irc-inspector-activity", cx));
    settle(cx);
    assert!(is_open(&board, cx));
    set_fleet(&hub, FleetState::Followed(Link::Live), cx);
    assert!(is_open(&board, cx), "news of the same ship keeps them");
    set_fleet(&hub, FleetState::Followed(Link::Reconnecting), cx);
    assert!(
        is_open(&board, cx),
        "connecting the retargeted stream keeps them"
    );
    cx.update(|window, _| assert!(window.find("irc-turns").visible()));
    set_fleet(&hub, FleetState::NoToken, cx);
    assert!(!is_open(&board, cx), "no longer live");
    set_fleet(&hub, live(), cx);
    assert!(!is_open(&board, cx), "live again, the ship's card");
}

#[gpui_kit::test]
fn opening_comms_closes_the_turns(cx: &mut TestAppContext) {
    let (board, cx) = opened(cx);
    cx.update(|window, cx| window.click("irc-comms-nav", cx));
    settle(cx);
    assert!(!is_open(&board, cx));
}

#[gpui_kit::test]
fn losing_access_closes_the_turns(cx: &mut TestAppContext) {
    use super::{answer, refresh, snapshot};

    let (board, cx) = opened(cx);
    answer(&board, Ok(snapshot(true, "first")), cx);
    refresh(&board, cx);
    answer(&board, Err(Error::Forbidden), cx);
    assert!(!is_open(&board, cx));
}

#[gpui_kit::test]
fn an_expanded_turn_stays_open_after_it_completes(cx: &mut TestAppContext) {
    use super::{answer, drawn, refresh, snapshot};
    use subspace_client_fleet::activity::TurnStatus;

    let (board, cx) = opened(cx);
    answer(&board, Ok(snapshot(true, "first")), cx);
    cx.update(|window, cx| window.click("irc-activity-turn:t-now", cx));
    settle(cx);
    assert!(drawn("irc-activity:t-now:i1:text", cx).is_empty());
    cx.update(|window, cx| window.click("irc-activity-turn:t-now", cx));
    settle(cx);
    let mut completed = snapshot(true, "second");
    completed.turns[1].summary.status = TurnStatus::Completed;
    refresh(&board, cx);
    answer(&board, Ok(completed), cx);
    assert_eq!(
        drawn("irc-activity:t-now:i1:text", cx),
        "Looking at\nthe logs"
    );
}
