//! Resolving an inline reference leaves the transcript in place.
use super::{answer, open_board};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Bounds, Pixels, TestAppContext, VisualTestContext};
use subspace_framework::contracts::issues::{IssueState, IssueSummary, ResolutionState, StateType};

const ROW: &str = "irc-line:2:row";

fn row(cx: &mut VisualTestContext) -> Bounds<Pixels> {
    cx.update(|window, _| window.find(ROW).bounds())
}

/// Draws until the answers the frame asked for have landed and are drawn.
fn settle(cx: &mut VisualTestContext) -> Bounds<Pixels> {
    for _ in 0..2 {
        cx.run_until_parked();
        cx.update(|window, cx| window.render_frame(cx));
    }
    cx.run_until_parked();
    row(cx)
}

fn assigned(identifier: &str) -> ResolutionState {
    ResolutionState::Available(
        IssueSummary::new(
            identifier,
            "Fixture title",
            &format!("https://api.example.test/api/v1/issues/{identifier}"),
            IssueState::new("In Progress", StateType::Started),
        )
        .with_assignee(Some("Rosa Fixture")),
    )
}

#[gpui_kit::test]
fn an_unanswered_reference_resolves_without_a_placeholder(cx: &mut TestAppContext) {
    let (_, hub, tracker, cx) = open_board(cx, true, "TST-30 lands today");
    let tracker = tracker.expect("a tracker");
    // The tracker leaves TST-30 out of its answer, so every frame so far is
    // drawn as the first one is: with no answer at all.
    let unanswered = settle(cx);
    cx.update(|_, cx| assert!(hub.read(cx).issues.state("TST-30").is_none()));
    answer(
        &tracker,
        "TST-30",
        super::summary("TST-30", "Fixture title"),
        cx,
    );
    let resolved = settle(cx);
    assert_eq!(super::state_dots(cx).len(), 1);
    assert_eq!(resolved.size.height, unanswered.size.height);
}

#[gpui_kit::test]
fn a_pending_reference_keeps_its_height_when_an_assigned_issue_lands(cx: &mut TestAppContext) {
    let (_, _, tracker, cx) = open_board(cx, true, "TST-13 lands today");
    let tracker = tracker.expect("a tracker");
    let pending = settle(cx);
    answer(&tracker, "TST-13", assigned("TST-13"), cx);
    let resolved = settle(cx);
    assert_eq!(super::state_dots(cx).len(), 1);
    assert_eq!(resolved.size.height, pending.size.height);
}

#[gpui_kit::test]
fn an_unresolved_issue_never_adds_a_row(cx: &mut TestAppContext) {
    let (_, _, tracker, cx) = open_board(cx, true, "TST-13 lands today");
    let tracker = tracker.expect("a tracker");
    let pending = settle(cx);
    for state in [
        ResolutionState::SignedOut,
        ResolutionState::Unavailable,
        ResolutionState::Failed,
    ] {
        answer(&tracker, "TST-13", state, cx);
        assert_eq!(settle(cx).size.height, pending.size.height);
    }
}

#[gpui_kit::test]
fn a_followed_transcript_stays_put_when_answers_land(cx: &mut TestAppContext) {
    const LINES: usize = 80;
    let text = format!("{}TST-13", "A fictional transcript line.\n".repeat(LINES));
    let (_, _, tracker, cx) = open_board(cx, true, &text);
    let tracker = tracker.expect("a tracker");
    let pending = settle(cx);
    answer(&tracker, "TST-13", assigned("TST-13"), cx);
    let resolved = settle(cx);
    assert_eq!(resolved, pending, "the row neither grows nor moves");
}
