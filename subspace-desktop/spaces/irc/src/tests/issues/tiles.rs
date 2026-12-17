//! Issue and pull request references stay inline in messages and threads.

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
    for (seq, key) in [(2, "TST-12"), (3, "TST-12"), (3, "TST-18")] {
        assert!(present(cx, &format!("irc-line:{seq}:row")));
        assert!(!present(cx, &format!("irc-line:{seq}:issue-preview:{key}")));
    }
}

#[gpui_kit::test]
fn selecting_a_thread_preloads_an_issue_named_only_in_its_reply(cx: &mut TestAppContext) {
    let (board, hub, _tracker, cx) = super::open_board(cx, true, "Earlier message");
    let room = channel("#subspace");
    let mut root = message(&room, "mira", "What is ready?", 4);
    root.id = Some("request".into());
    let mut reply = message(&room, "lee", "**Ready** for review on TST-18.", 5);
    reply.id = Some("reply".into());
    reply.reply_to = root.id.clone();
    inject(&hub, vec![Event::Line(root), Event::Line(reply)], cx);
    let root_id = "request".to_owned();
    board.update_in(cx, |board, window, cx| {
        crate::thread::open(board, &room, root_id, window, cx)
    });
    settle(cx);
    hub.read_with(cx, |hub, _| {
        assert!(matches!(
            hub.issues.state("TST-18"),
            Some(ResolutionState::Available(_))
        ));
    });
}

#[gpui_kit::test]
fn a_pull_request_stays_inline_while_loading_and_after_resolution(cx: &mut TestAppContext) {
    use super::super::pull_requests::{KEY, Prs, answer, details, open_board};
    let (_, hub, board, cx) = open_board(cx, Prs::Running, "[PR:octo-org/api#421] is up");
    let board = board.expect("a PRs fixture");
    settle(cx);
    let tile = format!("irc-line:2:pr-tile:{KEY}");
    let loading = bounds(cx, "irc-line:2:row");
    assert!(!present(cx, &format!("irc-line:2:pr-loading:{KEY}")));
    let full = details().with_check_counts(Some(CheckCounts::new(4, 5)));
    answer(&board, PrState::Available(full), cx);
    settle(cx);
    assert!(!present(cx, &tile));
    assert_eq!(super::super::pull_requests::chips(cx).len(), 1);
    assert_eq!(bounds(cx, "irc-line:2:row").size, loading.size);
    inject(
        &hub,
        said(&["merged [PR:octo-org/api#421], see https://github.com/octo-org/api/pull/421"]),
        cx,
    );
    settle(cx);
    assert!(!present(cx, &tile));
    assert!(present(cx, "irc-line:3:row"));
    assert!(!present(cx, &format!("irc-line:3:pr-tile:{KEY}")));
}

#[gpui_kit::test]
fn the_thread_root_and_reply_keep_pull_requests_inline(cx: &mut TestAppContext) {
    use super::super::pull_requests::{KEY, Prs, answer, details, open_board};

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
            let tile = SharedString::from(format!("irc-line:{seq}:pr-tile:{KEY}"));
            assert!(thread.find_all(tile).is_empty());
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
    use super::super::pull_requests::{KEY, Prs, answer, open_board};
    let (_, _, board, cx) = open_board(cx, Prs::Running, "[PR:octo-org/api#421] is up");
    let board = board.expect("a PRs fixture");
    settle(cx);
    let loading = bounds(cx, "irc-line:2:row");
    for state in [PrState::Unavailable, PrState::SignedOut, PrState::Failed] {
        answer(&board, state, cx);
        settle(cx);
        assert!(!present(cx, &format!("irc-line:2:pr-loading:{KEY}")));
        assert!(!present(cx, &format!("irc-line:2:pr-unavailable:{KEY}")));
        assert!(!present(cx, &format!("irc-line:2:pr-tile:{KEY}")));
        assert_eq!(
            bounds(cx, "irc-line:2:row").size.height,
            loading.size.height
        );
    }
}
