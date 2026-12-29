//! Issue and pull request references stay inline in messages and threads.
mod scroll;

use crate::fixtures::{channel, message};
use crate::tests::inject;
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Bounds, Pixels, SharedString, TestAppContext, VisualTestContext, px, size};
use subspace_client_irc::Event;
use subspace_framework::contracts::github::{CheckCounts, ResolutionState as PrState};
use subspace_framework::contracts::issues::ResolutionState;

fn present(cx: &mut VisualTestContext, id: &str) -> bool {
    let id = SharedString::from(id.to_owned());
    cx.update(move |window, _| window.try_find(id).is_some())
}

fn bounds(cx: &mut VisualTestContext, id: &str) -> Bounds<Pixels> {
    let id = SharedString::from(id.to_owned());
    cx.update(move |window, _| window.find(id).bounds())
}

/// A window tall enough to draw every row of these short transcripts.
fn tall(cx: &mut VisualTestContext) {
    cx.update(|window, _| window.resize(size(px(1200.), px(2400.))));
    settle(cx);
}

fn settle(cx: &mut VisualTestContext) {
    for _ in 0..2 {
        cx.run_until_parked();
        cx.update(|window, cx| window.render_frame(cx));
    }
    cx.run_until_parked();
}

/// Lines from `amy` in `#subspace`, from minute 4 on.
fn said(texts: &[&str]) -> Vec<Event> {
    let room = channel("#subspace");
    texts
        .iter()
        .zip(4..)
        .map(|(text, minute)| Event::Line(message(&room, "amy", text, minute)))
        .collect()
}

#[gpui_kit::test]
fn issues_stay_inline_on_first_and_repeated_mentions(cx: &mut TestAppContext) {
    let (_, hub, _tracker, cx) = super::open_board(cx, true, "TST-12 is the gate");
    tall(cx);
    inject(&hub, said(&["TST-12 again and TST-18 too"]), cx);
    settle(cx);
    assert_eq!(super::state_dots(cx).len(), 3);
    cx.update(|window, _| {
        for node in gpui_kit::base::test_support::snapshots(window) {
            if node
                .path()
                .last()
                .is_some_and(|id| id.to_string().starts_with("irc-reference:"))
            {
                assert_eq!(
                    node.focused(),
                    None,
                    "the transcript owns keyboard navigation"
                );
            }
        }
    });
    assert_eq!(super::super::pull_requests::chips(cx).len(), 3);
}

fn open_reply(
    board: &gpui_kit::Entity<crate::Irc>,
    hub: &gpui_kit::Entity<crate::hub::Hub>,
    text: &str,
    cx: &mut VisualTestContext,
) {
    hub.update(cx, |hub, cx| {
        hub.initiatives.catalog.clone().update(cx, |catalog, cx| {
            catalog.set_memberships_for_test(
                Some("fixture-user".into()),
                Ok(crate::tests::initiatives::aurora()),
                cx,
            )
        })
    });
    let room = channel("#aurora-lark");
    let mut root = message(&room, "mira", "What is ready?", 4);
    root.id = Some("request".into());
    let mut reply = message(&room, "lee", text, 5);
    reply.id = Some("reply".into());
    reply.reply_to = root.id.clone();
    inject(
        hub,
        vec![
            Event::Capabilities {
                network: room.network.clone(),
                enabled: vec![crate::thread::MESSAGE_TAGS.to_owned()],
            },
            Event::Joined {
                buffer: room.clone(),
            },
            Event::Line(root),
            Event::Line(reply),
        ],
        cx,
    );
    board.update_in(cx, |board, window, cx| {
        subspace_framework::dashboard::chat_input::bind_keys(cx);
        crate::conversation::bind_keys(cx);
        crate::view::reveal(board, &room, cx);
        crate::thread::open(board, &room, "request".into(), window, cx)
    });
    settle(cx);
    board.update_in(cx, |board, window, cx| {
        crate::thread::focus_reply(board, &room, window, cx)
    });
    settle(cx);
}

fn tab_to_preview(id: &str, cx: &mut VisualTestContext) {
    cx.simulate_keystrokes("shift-tab");
    settle(cx);
    assert!(
        present(cx, id),
        "Shift+Tab from the reply editor reveals {id}"
    );
}

#[gpui_kit::test]
fn selecting_a_thread_preloads_an_issue_named_only_in_its_reply(cx: &mut TestAppContext) {
    let (board, hub, _tracker, cx) = super::open_board(cx, true, "Earlier message");
    open_reply(
        &board,
        &hub,
        "**Ready** for review on TST-18 and TST-12.",
        cx,
    );
    tab_to_preview("irc-issue-hover-card", cx);
    cx.update(|window, _| {
        assert!(
            window
                .find("irc-issue-hover-card")
                .label()
                .unwrap()
                .starts_with("TST-18: A longer issue title")
        );
    });
    cx.update(|window, cx| window.focus_next(cx));
    settle(cx);
    cx.update(|window, _| {
        assert!(
            window
                .find("irc-issue-hover-card")
                .label()
                .unwrap()
                .starts_with("TST-12: Fixture title")
        );
    });
    cx.update(|window, cx| window.focus_prev(cx));
    settle(cx);
    cx.update(|window, _| {
        assert!(
            window
                .find("irc-issue-hover-card")
                .label()
                .unwrap()
                .starts_with("TST-18:")
        );
    });
    cx.update(|window, cx| window.focus_prev(cx));
    settle(cx);
    assert!(!present(cx, "irc-issue-tooltip"));
    hub.read_with(cx, |hub, _| {
        assert!(matches!(
            hub.issues.state("TST-18"),
            Some(ResolutionState::Available(_))
        ));
    });
}

#[gpui_kit::test]
fn a_pull_request_stays_inline_while_loading_and_after_resolution(cx: &mut TestAppContext) {
    use super::super::pull_requests::{Prs, answer, details, open_board};
    let (_, hub, board, cx) = open_board(cx, Prs::Running, "[PR:octo-org/api#421] is up");
    let board = board.expect("a PRs fixture");
    settle(cx);
    let loading = bounds(cx, "irc-line:2:row");
    let full = details().with_check_counts(Some(CheckCounts::new(4, 5)));
    answer(&board, PrState::Available(full), cx);
    settle(cx);
    assert_eq!(super::super::pull_requests::chips(cx).len(), 1);
    assert_eq!(bounds(cx, "irc-line:2:row").size, loading.size);
    inject(
        &hub,
        said(&["merged [PR:octo-org/api#421], see https://github.com/octo-org/api/pull/421"]),
        cx,
    );
    settle(cx);
    assert_eq!(super::super::pull_requests::chips(cx).len(), 3);
}

#[gpui_kit::test]
fn the_thread_root_and_reply_keep_pull_requests_inline(cx: &mut TestAppContext) {
    use super::super::pull_requests::{Prs, answer, details, open_board};

    let (channels, hub, prs, cx) =
        open_board(cx, Prs::Running, "Earlier mention [PR:octo-org/api#421]");
    let prs = prs.expect("a PRs fixture");
    let room = channel("#subspace");
    let mut root = message(&room, "amy", "Review [PR:octo-org/api#421]", 4);
    root.id = Some("review".into());
    let mut reply = message(
        &room,
        "bob",
        "See https://github.com/octo-org/api/pull/421",
        5,
    );
    reply.id = Some("reply".into());
    reply.reply_to = root.id.clone();
    inject(&hub, vec![Event::Line(root), Event::Line(reply)], cx);
    answer(&prs, PrState::Available(details()), cx);
    channels.update_in(cx, |channels, window, cx| {
        crate::reveal::open_thread(channels, (&room.network, "#subspace"), "review", window, cx);
    });
    settle(cx);

    cx.update(|window, _| {
        let thread = window.within("irc-thread");
        for seq in [3, 4] {
            assert_eq!(
                thread
                    .find_all(SharedString::from(format!("irc-thread-line:{seq}")))
                    .len(),
                1
            );
        }
    });
}

#[gpui_kit::test]
fn an_unresolved_pull_request_leaves_its_inline_reference_without_a_tile(cx: &mut TestAppContext) {
    use super::super::pull_requests::{Prs, answer, open_board};
    let (_, _, board, cx) = open_board(cx, Prs::Running, "[PR:octo-org/api#421] is up");
    let board = board.expect("a PRs fixture");
    settle(cx);
    let loading = bounds(cx, "irc-line:2:row");
    for state in [PrState::Unavailable, PrState::SignedOut, PrState::Failed] {
        answer(&board, state, cx);
        settle(cx);
        assert_eq!(super::super::pull_requests::chips(cx).len(), 1);
        assert_eq!(
            bounds(cx, "irc-line:2:row").size.height,
            loading.size.height
        );
    }
}

#[gpui_kit::test]
fn a_thread_only_pr_has_a_passive_preview_and_opens_on_enter(cx: &mut TestAppContext) {
    use super::super::pull_requests::{Prs, answer, details, open_board};
    let (board, hub, prs, cx) = open_board(cx, Prs::Running, "Earlier");
    open_reply(&board, &hub, "See [PR:octo-org/api#421]", cx);
    let full = details().with_check_counts(Some(CheckCounts::new(5, 5)));
    answer(&prs.unwrap(), PrState::Available(full), cx);
    tab_to_preview("irc-pr-hover-card", cx);
    assert!(crate::tests::tooltip_text("irc-pr-tooltip", cx).contains("5 of 5 checks passed"));
    cx.update(|window,_| {
        let card = window.find("irc-pr-hover-card");
        assert_eq!(card.label(),Some("octo-org/api#421, Keep pull request context beside the conversation, Open, Approved, Checks passed, 5 of 5 checks passed"));
    });
    cx.simulate_keystrokes("escape");
    settle(cx);
    assert!(!present(cx, "irc-pr-tooltip"));
    let (asked, _subscription) = super::super::pull_requests::watch(&board, cx);
    cx.simulate_keystrokes("enter");
    cx.simulate_event(gpui_kit::KeyUpEvent {
        keystroke: gpui_kit::Keystroke::parse("enter").unwrap(),
    });
    settle(cx);
    assert_eq!(
        asked.borrow().navigated.as_deref(),
        Some("https://github.com/octo-org/api/pull/421")
    );
}
