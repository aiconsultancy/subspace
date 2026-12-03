//! Tiles in the transcript. Issue tiles appear with their first mention.
//! Pull request tiles appear once per message that mentions them.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Bounds, Pixels, SharedString, TestAppContext, VisualTestContext, px, size};
use subspace_client_irc::Event;
use subspace_framework::contracts::github::{CheckCounts, ResolutionState as PrState};
use subspace_framework::contracts::issues::{
    IssueProgress, IssueState, IssueSummary, ResolutionState, StateType,
};

use crate::fixtures::{channel, message};
use crate::tests::inject;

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
fn an_issue_named_again_shows_its_tile_only_under_the_first_message(cx: &mut TestAppContext) {
    // The tracker stays alive: a dropped responder withdraws the scope.
    let (_, hub, _tracker, cx) = super::open_board(cx, true, "TST-12 is the gate");
    tall(cx);
    let first = bounds(cx, "irc-line:2:row");
    assert!(present(cx, "irc-line:2:issue-preview:TST-12"));
    inject(
        &hub,
        said(&["TST-12 again", "still TST-12, and TST-18"]),
        cx,
    );
    settle(cx);
    assert!(
        present(cx, "irc-line:2:issue-preview:TST-12"),
        "the first keeps it"
    );
    assert!(!present(cx, "irc-line:3:issue-preview:TST-12"));
    assert!(!present(cx, "irc-line:4:issue-preview:TST-12"));
    assert!(
        present(cx, "irc-line:4:issue-preview:TST-18"),
        "a new issue gets one"
    );
    assert_eq!(bounds(cx, "irc-line:2:row").size, first.size);
    let repeat = bounds(cx, "irc-line:3:row").size.height;
    let tiled = bounds(cx, "irc-line:4:row").size.height;
    assert!(repeat < tiled, "a repeat is text only");
}

#[gpui_kit::test]
fn issue_and_pull_request_tiles_have_the_same_width_without_a_disclosure(cx: &mut TestAppContext) {
    use super::super::pull_requests::{KEY, details};
    use subspace_framework::contracts::github::Resolution;

    let (_, hub, _tracker, cx) = super::open_board(cx, true, "TST-12 and [PR:octo-org/api#421]");
    hub.update(cx, |hub, cx| {
        hub.pull_requests
            .record(vec![Resolution::new(KEY, PrState::Available(details()))]);
        cx.notify();
    });
    tall(cx);
    let issue = "irc-line:2:issue-preview:TST-12:open";
    let pr = format!("irc-line:2:pr-tile:{KEY}:open");
    assert_eq!(bounds(cx, issue).size, bounds(cx, &pr).size);
    assert!(!present(cx, "irc-line:2:issue-summary:TST-12:toggle"));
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
fn history_loaded_above_leaves_the_tile_where_it_was(cx: &mut TestAppContext) {
    // The tracker stays alive: a dropped responder withdraws the scope.
    let (_, hub, _tracker, cx) = super::open_board(cx, true, "TST-12 is the gate");
    tall(cx);
    let before = bounds(cx, "irc-line:2:row");
    let room = channel("#subspace");
    let older = Event::History {
        buffer: room.clone(),
        lines: vec![message(&room, "amy", "first TST-12 mention", -30)],
        complete: true,
    };
    inject(&hub, vec![older], cx);
    settle(cx);
    assert!(present(cx, "irc-line:2:issue-preview:TST-12"));
    assert!(present(cx, "irc-line:-1:row"), "the older line is shown");
    assert!(!present(cx, "irc-line:-1:issue-preview:TST-12"));
    assert_eq!(bounds(cx, "irc-line:2:row").size, before.size);
}

#[gpui_kit::test]
fn an_issue_tile_shows_its_tracker_facts_and_progress(cx: &mut TestAppContext) {
    let (_, _, tracker, cx) = super::open_board(cx, true, "TST-40 next");
    let tracker = tracker.expect("a tracker");
    settle(cx);
    let loading = bounds(cx, "irc-line:2:row");
    assert!(present(cx, "irc-line:2:issue-loading:TST-40"));
    let summary = IssueSummary::new(
        "TST-40",
        "Hold the last frame while tiles decode",
        "https://api.example.test/api/v1/issues/TST-40",
        IssueState::new("Todo", StateType::Unstarted),
    )
    .with_markers(true, false)
    .with_assignee(Some("aurora-lyra"))
    .with_assignee_kind(Some("agent"))
    .with_assignee_rank(Some("captain"))
    .with_progress(Some(IssueProgress::new(1, 2)))
    .with_ready_for_agents(Some(true));
    super::answer(&tracker, "TST-40", ResolutionState::Available(summary), cx);
    settle(cx);
    assert!(present(cx, "irc-line:2:issue-preview:TST-40"));
    assert!(
        present(cx, "issue-tile-progress:TST-40"),
        "the progress bar"
    );
    assert!(
        present(cx, "issue-tile-agent:TST-40"),
        "the captain's icon (Small)"
    );
    cx.update(|window, _| {
        let label = window
            .find("irc-line:2:issue-preview:TST-40:open")
            .label()
            .map(str::to_owned)
            .unwrap_or_default();
        for fact in [
            "ready for agents",
            "Tracker",
            "assigned to captain aurora-lyra",
            "1 of 2 done",
        ] {
            assert!(label.contains(fact), "{fact} in {label}");
        }
    });
    assert_eq!(bounds(cx, "irc-line:2:row").size, loading.size);
}

#[gpui_kit::test]
fn a_pull_request_tile_loads_in_place_and_shows_once_per_message(cx: &mut TestAppContext) {
    use super::super::pull_requests::{KEY, Prs, answer, details, open_board};
    let (_, hub, board, cx) = open_board(cx, Prs::Running, "[PR:octo-org/api#421] is up");
    let board = board.expect("a PRs fixture");
    settle(cx);
    let tile = format!("irc-line:2:pr-tile:{KEY}");
    let loading = bounds(cx, "irc-line:2:row");
    assert!(present(cx, &format!("irc-line:2:pr-loading:{KEY}")));
    let full = details().with_check_counts(Some(CheckCounts::new(4, 5)));
    answer(&board, PrState::Available(full), cx);
    settle(cx);
    assert!(present(cx, &tile));
    assert!(present(cx, &format!("pr-tile-checks:{KEY}")));
    cx.update(|window, _| {
        let label = window
            .find(SharedString::from(format!("{tile}:open")))
            .label()
            .map(str::to_owned)
            .unwrap_or_default();
        for fact in ["Open", "octo-org/api", "+120 −8", "4 of 5 checks passed"] {
            assert!(label.contains(fact), "{fact} in {label}");
        }
    });
    assert_eq!(bounds(cx, "irc-line:2:row").size, loading.size);
    inject(
        &hub,
        said(&["merged [PR:octo-org/api#421], see https://github.com/octo-org/api/pull/421"]),
        cx,
    );
    settle(cx);
    assert!(present(cx, &tile));
    cx.update(|window, _| {
        let tile = SharedString::from(format!("irc-line:3:pr-tile:{KEY}"));
        assert_eq!(window.find_all(tile).len(), 1);
    });
}

#[gpui_kit::test]
fn the_thread_root_and_reply_each_show_the_pull_request(cx: &mut TestAppContext) {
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
            assert_eq!(thread.find_all(tile).len(), 1);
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
        assert!(bounds(cx, "irc-line:2:row").size.height < loading.size.height);
    }
}
