//! Pointer activation of a selectable IRC issue reference.

use std::{cell::RefCell, rc::Rc};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ClipboardItem, TestAppContext};
use subspace_framework::dashboard::DashboardEvent;

use super::open_board;

#[gpui_kit::test]
fn secondary_click_copies_the_displayed_issue_text_and_primary_click_opens_issues(
    cx: &mut TestAppContext,
) {
    let (board, _, _, cx) = open_board(cx, true, "TST-13 is still loading");
    let destination = Rc::new(RefCell::new(None));
    let _subscription = cx.update(|window, cx| {
        let received = destination.clone();
        let subscription = cx.subscribe(&board, move |_, event: &DashboardEvent, _| {
            if let DashboardEvent::Navigate(link) = event {
                *received.borrow_mut() = Some(link.url.clone());
            }
        });
        cx.write_to_clipboard(ClipboardItem::new_string("unchanged".into()));
        window.render_frame(cx);
        window.right_click("irc-reference:Some(0..36)", cx);
        subscription
    });
    cx.run_until_parked();
    assert!(destination.borrow().is_none());
    assert!(cx.opened_url().is_none());
    cx.update(|window, cx| {
        window.render_frame(cx);
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("Copy"));
        assert_eq!(menu.find(1usize).label(), Some("Select all"));
        assert!(menu.try_find(2usize).is_none());
        menu.click(0usize, cx);
    });
    assert_eq!(
        cx.read_from_clipboard()
            .and_then(|item| item.text())
            .as_deref(),
        Some("TST-13")
    );
    cx.update(|window, cx| window.click("irc-reference:Some(0..36)", cx));
    cx.run_until_parked();
    assert_eq!(
        destination.borrow().as_deref(),
        Some("https://api.example.test/api/v1/issues/TST-13?profile=dev")
    );
    assert!(cx.opened_url().is_none());
}

#[gpui_kit::test]
fn a_command_asks_for_every_fact_of_an_issue_known_by_its_label(cx: &mut TestAppContext) {
    use crate::tests::completion::focused_composer;
    use subspace_framework::contracts::issues::ResolutionState;

    let (board, hub, tracker, cx) = open_board(cx, true, "TST-12 and TST-18");
    let ResolutionState::Available(mut label) = super::summary("TST-12", "A newer title") else {
        unreachable!()
    };
    label.partial = true;
    let label = ResolutionState::Available(label);
    super::answer(tracker.as_ref().unwrap(), "TST-12", label, cx);
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
    cx.run_until_parked();
    hub.read_with(cx, |hub, _| {
        let held = hub.issues.state("TST-12");
        assert!(matches!(held, Some(ResolutionState::Available(held)) if held.partial));
    });
    let room = crate::fixtures::channel("#subspace");
    let conversation = board.read_with(cx, |board, _| board.dock.open[&room].entity.clone());
    focused_composer(&conversation, cx);
    // Whether an issue is ready for agents is not on its label.
    for issue in ["TST-18", "TST-12", "TST-30"] {
        cx.simulate_keystrokes("cmd-a backspace");
        cx.simulate_input(&format!("/ready {issue}"));
    }
    cx.run_until_parked();
    let in_full = tracker.unwrap().read_with(cx, |it, _| it.in_full.clone());
    assert!(!in_full.is_empty() && in_full.iter().all(|it| it == "TST-12"));
}
