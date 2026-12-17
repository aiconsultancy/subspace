//! Preview rendering, shared navigation, and scope changes through the fixture broker.

use std::{cell::RefCell, rc::Rc};

use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use subspace_framework::contracts::issues::{Changed, CurrentScope, IssueScope, ResolutionState};
use subspace_framework::dashboard::{DashboardEvent, contracts};

use super::{TRACKER, open_board, open_room};

#[gpui_kit::test]
fn inline_issues_navigate_to_the_responder(cx: &mut TestAppContext) {
    const TILE: &str = "irc-line:2:issue-preview:TST-12";
    let text = "TST-12 [same issue](https://linear.example.com/workspace/issue/TST-12/fixture) TST-13 `see TST-14`";
    let (board, _, tracker, cx) = open_board(cx, true, text);
    let events = Rc::new(RefCell::new(Vec::new()));
    let _subscription = cx.update(|_, cx| {
        let sink = events.clone();
        cx.subscribe(&board, move |_, event: &DashboardEvent, _| {
            if let DashboardEvent::Navigate(link) = event {
                sink.borrow_mut().push(link.clone());
            }
        })
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find_all(TILE).is_empty());
        assert!(
            window
                .find_all("irc-line:2:issue-preview:TST-13")
                .is_empty()
        );
        window.click("irc-reference:Some(0..36)", cx);
    });
    cx.run_until_parked();
    let events = events.borrow();
    assert_eq!(events.len(), 1);
    assert_eq!(
        events[0].url,
        "https://api.example.test/api/v1/issues/TST-12?profile=dev"
    );
    assert_eq!(
        events[0].responder,
        contracts::MessageKey::request::<CurrentScope>()
    );
    assert_eq!(
        cx.update(|_, cx| tracker.unwrap().read(cx).asked.clone()),
        [vec!["TST-12".to_owned(), "TST-13".to_owned()]],
    );
}

#[gpui_kit::test]
fn changing_scope_keeps_the_message(cx: &mut TestAppContext) {
    const TILE: &str = "irc-line:2:issue-preview:TST-12";
    let (_, tracker, cx) = open_room(cx, true, "TST-12 and its link");
    let tracker = tracker.unwrap();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find_all(TILE).is_empty());
        tracker.update(cx, |tracker, _| {
            let next = IssueScope::new("dev", "Subspace API", "https://other-api.example.test/api");
            tracker.scope = Some(next.with_project_keys(["TST"]));
            tracker
                .answers
                .insert("TST-12".into(), ResolutionState::Unavailable);
        });
        assert!(contracts::publish(TRACKER, Changed, cx).is_ok());
    });
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find_all(TILE).is_empty());
        assert_eq!(
            window.find("irc-line:2:row").label(),
            Some("bob: TST-12 and its link")
        );
    });
}

#[gpui_kit::test]
fn withdrawing_scope_clears_the_answer_and_keeps_the_message(cx: &mut TestAppContext) {
    const TILE: &str = "irc-line:2:issue-preview:TST-12";
    let (hub, tracker, cx) = open_room(cx, true, "TST-12 and its link");
    let tracker = tracker.unwrap();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find_all(TILE).is_empty());
        tracker.update(cx, |tracker, _| tracker.scope = None);
        assert!(contracts::publish(TRACKER, Changed, cx).is_ok());
    });
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(hub.read(cx).issues.state("TST-12").is_none());
        assert!(window.find_all(TILE).is_empty());
        assert_eq!(
            window.find("irc-line:2:row").label(),
            Some("bob: TST-12 and its link")
        );
    });
}
