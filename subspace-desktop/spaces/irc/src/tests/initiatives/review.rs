//! A running request's line still announced as status when it opens a
//! thread, and the Ship tab's In play here asking for its references when
//! the tab is chosen, and only while the Space shows a ship's Ship tab.

use std::{cell::RefCell, rc::Rc};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{App, Entity, Role, TestAppContext, VisualTestContext, Window, px, size};
use subspace_client_irc::{BufferKey, Event};
use subspace_framework::contracts::{
    github,
    issues::{self, CurrentScope, IssueScope},
};
use subspace_framework::dashboard::{
    Dashboard as _, DashboardEvent,
    contracts::{self, BoardContracts, Declaration},
};

use super::super::inject;
use super::super::remove::settle;
use super::fleet::ship;
use super::thread::finished;
use crate::Irc;
use crate::fixtures::{channel, message};
use crate::hub::Hub;
use crate::thread::MESSAGE_TAGS;
use crate::tiles::ReferenceKey;
use crate::view::{self, InspectorTab};

#[gpui_kit::test]
fn a_linked_status_line_is_still_announced_as_status(cx: &mut TestAppContext) {
    let (_, _, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, _| {
        assert_eq!(window.find("irc-status:ask1").role(), Some(Role::Button));
        assert_eq!(
            window.find("irc-status:ask1:live").role(),
            Some(Role::Status)
        );
    });
}

#[gpui_kit::test]
fn choosing_the_ship_tab_asks_for_what_in_play_lists(cx: &mut TestAppContext) {
    const KEY: &str = "acme/web#492";
    let (board, hub, cx) = ship(cx);
    board.update(cx, |board, cx| {
        board.inspector_tab = InspectorTab::People;
        cx.notify();
    });
    settle(cx);
    // A tile whose message is out of view: kept, but no row asked for it.
    hub.update(cx, |hub, _| {
        let room = channel("#aurora-lark");
        let seq = hub
            .state
            .buffer(&room)
            .and_then(|held| held.entries.front())
            .map(|entry| entry.seq)
            .unwrap();
        let found = [(seq, vec![ReferenceKey::PullRequest(KEY.into())])];
        hub.tiles.read(&room, u64::MAX, (&[seq], &found));
    });
    assert!(hub.read_with(cx, |hub, _| hub.pull_requests.state(KEY).is_none()));
    cx.update(|window, cx| window.click(("workspace-inspector-tab", 0usize), cx));
    settle(cx);
    assert!(
        hub.read_with(cx, |hub, _| hub.pull_requests.state(KEY).is_some()),
        "asked for as the tab shows"
    );
}

const IN_PLAY: &str = "acme/web#492";

/// A first mention of [`IN_PLAY`] kept by `room`'s first message, as if that
/// message were out of view, so no row asks for it; then the board syncs.
fn tile_out_of_view(
    (board, hub): (&Entity<Irc>, &Entity<Hub>),
    room: &BufferKey,
    cx: &mut VisualTestContext,
) {
    remember_tiles(
        hub,
        room,
        vec![ReferenceKey::PullRequest(IN_PLAY.into())],
        cx,
    );
    board.update(cx, view::sync);
    settle(cx);
}

fn remember_tiles(
    hub: &Entity<Hub>,
    room: &BufferKey,
    references: Vec<ReferenceKey>,
    cx: &mut VisualTestContext,
) {
    hub.update(cx, |hub, _| {
        let seq = hub
            .state
            .buffer(room)
            .and_then(|held| held.entries.front())
            .map(|entry| entry.seq)
            .unwrap();
        let found = [(seq, references)];
        hub.tiles.read(room, u64::MAX, (&[seq], &found));
    });
}

fn asked(hub: &Entity<Hub>, cx: &mut VisualTestContext) -> bool {
    hub.read_with(cx, |hub, _| hub.pull_requests.state(IN_PLAY).is_some())
}

#[gpui_kit::test]
fn an_ordinary_channel_never_asks_for_what_it_has_in_play(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    let lobby = channel("#lobby");
    inject(
        &hub,
        vec![
            Event::Joined {
                buffer: lobby.clone(),
            },
            Event::Line(message(&lobby, "mira", "Morning.", 4)),
        ],
        cx,
    );
    board.update(cx, |board, cx| {
        view::reveal(board, &lobby, cx);
        board.inspector_tab = InspectorTab::Subject;
    });
    settle(cx);
    tile_out_of_view((&board, &hub), &lobby, cx);
    assert!(!asked(&hub, cx), "no Ship tab shows it");
}

#[gpui_kit::test]
fn an_inactive_view_never_asks_for_what_is_in_play(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    board.update(cx, |board, _| {
        board.inspector_tab = InspectorTab::Subject;
        board.active = false;
    });
    tile_out_of_view((&board, &hub), &channel("#aurora-lark"), cx);
    assert!(!asked(&hub, cx), "nothing shows it");
    board.update(cx, |board, cx| {
        board.active = true;
        view::sync(board, cx);
    });
    settle(cx);
    assert!(asked(&hub, cx), "asked once the view is in front");
}

#[gpui_kit::test]
fn refreshing_a_pull_request_keeps_its_ship_inspector_row(cx: &mut TestAppContext) {
    use subspace_framework::contracts::github::{
        PullRequestDetails, PullRequestStatus, Resolution, ResolutionState,
    };
    const ROW: &str = "irc-inspector-play:acme/web#492";
    let (board, hub, cx) = ship(cx);
    tile_out_of_view((&board, &hub), &channel("#aurora-lark"), cx);
    let summary = PullRequestDetails::new(
        IN_PLAY,
        "Keep viewport updates stable",
        "https://github.com/acme/web/pull/492",
        PullRequestStatus::Merged,
    );
    let show = |state: ResolutionState, cx: &mut VisualTestContext| {
        hub.update(cx, |hub, cx| {
            hub.pull_requests
                .record(vec![Resolution::new(IN_PLAY, state)]);
            cx.notify();
        });
        settle(cx);
    };
    show(ResolutionState::Available(summary), cx);
    let label = |cx: &mut VisualTestContext| {
        cx.update(|window, _| window.find(ROW).label().unwrap().to_owned())
    };
    let before = label(cx);
    assert_eq!(before, "acme/web#492 Keep viewport updates stable Merged");

    show(ResolutionState::Pending, cx);
    assert_eq!(label(cx), before);
}

const ISSUE: &str = "TST-12";

fn seed_navigation_rows(
    board: &Entity<Irc>,
    hub: &Entity<Hub>,
    room: &BufferKey,
    cx: &mut VisualTestContext,
) {
    hub.update(cx, |hub, _| {
        let scope = IssueScope::new("dev", "Fixture", "https://api.example.test/api");
        hub.issues.set_scope(Some(scope.with_project_keys(["TST"])));
        hub.issues.record(vec![issues::Resolution::new(
            ISSUE,
            issues::ResolutionState::Pending,
        )]);
        hub.pull_requests.record(vec![github::Resolution::new(
            IN_PLAY,
            github::ResolutionState::Unavailable,
        )]);
    });
    remember_tiles(
        hub,
        room,
        vec![
            ReferenceKey::Issue(ISSUE.into()),
            ReferenceKey::PullRequest(IN_PLAY.into()),
        ],
        cx,
    );
    board.update(cx, view::sync);
    settle(cx);
}

fn focus_row(window: &mut Window, row: &'static str, cx: &mut App) {
    for _ in 0..64 {
        window.focus_next(cx);
        window.render_frame(cx);
        if window.find(row).focused() == Some(true) {
            return;
        }
    }
    panic!("keyboard focus did not reach {row}");
}

fn activate_inspector_rows(
    issue: &'static str,
    pull_request: &'static str,
    cx: &mut VisualTestContext,
) {
    let width = cx.update(|window, cx| {
        assert_eq!(window.find(issue).role(), Some(Role::Button));
        assert_eq!(window.find(pull_request).role(), Some(Role::Button));
        window.click(issue, cx);
        window.viewport_size().width
    });
    cx.simulate_resize(size(width, px(120.)));
    settle(cx);
    cx.update(|window, cx| {
        let viewport = window.find("workspace-inspector-body").bounds();
        let row = window.find(pull_request).bounds();
        assert!(
            row.top() >= viewport.bottom(),
            "{row:?} should start below {viewport:?}"
        );
        focus_row(window, pull_request, cx);
    });
    settle(cx);
    cx.update(|window, cx| {
        let viewport = window.find("workspace-inspector-body").bounds();
        let row = window.find(pull_request).bounds();
        assert!(row.top() >= viewport.top() && row.bottom() <= viewport.bottom());
        window.press("enter", cx);
    });
}

#[gpui_kit::test]
fn in_play_rows_open_issues_and_pull_requests_from_the_ship_channel(cx: &mut TestAppContext) {
    const ISSUE_ROW: &str = "irc-inspector-play:TST-12";
    const PR_ROW: &str = "irc-inspector-play:acme/web#492";
    const ISSUES: BoardContracts = BoardContracts::new(&[Declaration::responds::<CurrentScope>()]);
    const PRS: BoardContracts =
        BoardContracts::new(&[Declaration::responds::<github::OpenPullRequest>()]);
    let (board, hub, cx) = ship(cx);
    let room = channel("#aurora-lark");
    let events = Rc::new(RefCell::new(Vec::new()));
    let _subscription = cx.update(|_, cx| {
        contracts::install(
            vec![
                (crate::ID, Irc::contracts()),
                ("fixture-issues", ISSUES),
                ("fixture-prs", PRS),
            ],
            cx,
        );
        let sink = events.clone();
        cx.subscribe(&board, move |_, event: &DashboardEvent, _| {
            if let DashboardEvent::Navigate(navigation) = event {
                sink.borrow_mut().push(navigation.clone());
            }
        })
    });
    seed_navigation_rows(&board, &hub, &room, cx);
    activate_inspector_rows(ISSUE_ROW, PR_ROW, cx);
    let events = events.borrow();
    assert_eq!(events.len(), 2);
    assert_eq!(
        events[0].url,
        "https://api.example.test/api/v1/issues/TST-12?profile=dev"
    );
    assert_eq!(events[1].url, "https://github.com/acme/web/pull/492");
    for event in events.iter() {
        assert_eq!(event.origin, crate::back::place(&room));
    }
}
