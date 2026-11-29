//! Keyboard and pointer navigation of the Ship tab's crew detail.

use std::time::Duration;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ScrollDelta, TestAppContext, VisualTestContext, point, px};
use subspace_client_fleet::{FleetApi, FleetRecord, FleetState, TokenStore};
use subspace_client_irc::Event;

use super::super::{inject, remove::settle};
use super::fleet::ship;
use super::live::{live, set_fleet, set_snapshot};
use crate::{fixtures::channel, view};

mod paging;

const ROW: &str = "irc-inspector-crew:wren";
const BACK: &str = "irc-crew-back";
const SHIP: (&str, usize) = ("workspace-inspector-tab", 0);
const THREAD: (&str, usize) = ("workspace-inspector-tab", 1);

pub(super) fn install_fleet_api(cx: &mut VisualTestContext) {
    cx.update(|_, cx| FleetApi::install_new(TokenStore::memory(), vec![], cx));
}

pub(super) fn round_trip(cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        window.click(SHIP, cx);
        for _ in 0..20 {
            if window.find(ROW).focused() == Some(true) {
                break;
            }
            window.focus_next(cx);
            window.render_frame(cx);
        }
        assert_eq!(window.find(ROW).focused(), Some(true));
        window.press("enter", cx);
        assert_eq!(window.find(BACK).label(), Some("Back to Ship"));
        assert_eq!(window.find(BACK).focused(), Some(true));
        window.press("space", cx);
        assert_eq!(window.find(ROW).focused(), Some(true));
        window.click(ROW, cx);
        assert!(window.find(BACK).visible());
        window.click(BACK, cx);
        assert!(window.find(ROW).visible());
    });
}

#[gpui_kit::test]
fn a_roster_without_fleet_api_shows_plain_rows(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    set_fleet(&hub, live(), cx);
    cx.update(|window, cx| {
        assert!(window.find(ROW).visible());
        assert_ne!(window.find(ROW).label(), Some("Open crew member Wren"));
        window.click(ROW, cx);
        assert!(window.try_find(BACK).is_none());
    });
    board.read_with(cx, |board, _| assert!(board.inspector_crew.is_none()));
}

#[gpui_kit::test]
fn activating_ship_from_the_keyboard_keeps_its_focus_and_tab_order(cx: &mut TestAppContext) {
    let (_, hub, cx) = ship(cx);
    set_fleet(&hub, live(), cx);
    cx.update(|window, cx| {
        window.click(THREAD, cx);
        assert_eq!(window.find(THREAD).selected(), Some(true));
        for _ in 0..30 {
            if window.find(SHIP).focused() == Some(true) {
                break;
            }
            window.focus_next(cx);
            window.render_frame(cx);
        }
        assert_eq!(window.find(SHIP).focused(), Some(true));
        assert_eq!(window.find(SHIP).selected(), Some(false));
        window.press("enter", cx);
        assert_eq!(window.find(SHIP).selected(), Some(true));
        assert_eq!(window.find(SHIP).focused(), Some(true));
        // Follow the same focus traversal as Tab in the app shell.
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find(THREAD).focused(), Some(true));
    });
}

#[gpui_kit::test]
fn thread_tab_pauses_refresh_until_the_ship_tab_returns(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    set_fleet(&hub, live(), cx);
    install_fleet_api(cx);
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.click(ROW, cx);
    });
    use view::inspector::crew::crew_read_visible_for_test;
    board.read_with(cx, |board, _| {
        assert!(crew_read_visible_for_test(board));
    });
    board.update_in(cx, |board, window, cx| {
        crate::thread::open(board, &channel("#aurora-lyra"), "root".into(), window, cx);
        assert!(!crew_read_visible_for_test(board));
    });
    cx.update(|window, cx| window.click(SHIP, cx));
    board.read_with(cx, |board, _| {
        assert!(crew_read_visible_for_test(board));
    });
}

#[gpui_kit::test]
fn crew_detail_explains_the_missing_token_even_without_a_roster(cx: &mut TestAppContext) {
    let (_, hub, cx) = ship(cx);
    set_fleet(&hub, live(), cx);
    let api = cx.update(|window, cx| {
        let api = FleetApi::install_new(TokenStore::memory(), vec![], cx);
        window.render_frame(cx);
        window.click(ROW, cx);
        assert!(window.find(BACK).visible());
        api
    });
    let record = FleetRecord::new("aurora", "Aurora", Some("http://127.0.0.1:9".into()));
    api.update(cx, |api, cx| api.set_fleets(vec![record], cx));
    settle(cx);
    set_fleet(&hub, FleetState::NoToken, cx);
    cx.update(|window, _| {
        assert!(window.find(BACK).visible());
        let reason_node = window.find("irc-inspector-reason");
        let reason = reason_node.label().unwrap_or_default();
        assert!(reason.starts_with("No token: "), "{reason}");
        assert!(reason.contains("Settings › Fleets"), "{reason}");
        assert!(!reason.contains("Showing the ship's roster"), "{reason}");
    });
}

#[gpui_kit::test]
fn an_expanded_roster_opens_the_thirtieth_member(cx: &mut TestAppContext) {
    const LAST: &str = "irc-inspector-crew:member-30";
    let (board, hub, cx) = ship(cx);
    install_fleet_api(cx);
    board.update(cx, crate::live::watch::sync);
    settle(cx);
    let mut snapshot = crate::live::tests::snapshot();
    let members = &mut snapshot.ships.get_mut("aurora-lyra").unwrap().crew_members;
    *members = (1..=30)
        .map(|i| {
            let mut member = subspace_client_fleet::model::CrewMember::default();
            member.id = format!("member-{i}");
            member.name = format!("Member {i}");
            member
        })
        .collect();
    set_snapshot(&hub, live(), &snapshot, cx);
    expand_and_scroll_roster(cx, LAST);
    cx.update(|window, cx| {
        assert_eq!(
            window.find(LAST).label(),
            Some("Open crew member Member 30")
        );
        let position = window.find(LAST).bounds();
        window.click(LAST, cx);
        assert!(window.find(BACK).visible());
        window.click(BACK, cx);
        assert_eq!(window.find(LAST).bounds(), position);
        assert_eq!(window.find(LAST).focused(), Some(true));
        window.click(LAST, cx);
    });
    let detail = snapshot.ships.get_mut("aurora-lyra").unwrap();
    detail.crew_members[29].contexts =
        serde_json::from_str(r#"[{"current":{"id":"task-chart","summary":"Chart the coast"}}]"#)
            .unwrap();
    set_snapshot(&hub, live(), &snapshot, cx);
    cx.update(|window, cx| window.click(BACK, cx));
    settle(cx);
    cx.update(|window, _| {
        let row = window.find(LAST);
        let viewport = window.find("workspace-inspector-body").bounds();
        assert_eq!(row.focused(), Some(true));
        assert!(row.bounds().top() >= viewport.top());
        assert!(row.bounds().bottom() <= viewport.bottom());
    });
}

fn expand_and_scroll_roster(cx: &mut VisualTestContext, last: &'static str) {
    const TOGGLE: &str = "irc-crew-toggle-roster";
    cx.update(|window, cx| {
        window.render_frame(cx);
        let first = window.find("irc-inspector-crew:member-1");
        assert!(first.path().contains(&"inspector-section:Crew".into()));
        assert!(window.try_find(last).is_none());
        assert_eq!(window.find(TOGGLE).label(), Some("Show all 30 members"));
        window.click(TOGGLE, cx);
        window.render_frame(cx);
        window.scroll(
            "workspace-inspector-body",
            ScrollDelta::Pixels(point(px(0.), px(-1600.))),
            cx,
        );
    });
    settle(cx);
}

fn partial_roster(cx: &mut TestAppContext, detail_stale: bool) -> &mut VisualTestContext {
    let (_, hub, cx) = ship(cx);
    let mut snapshot = crate::live::tests::snapshot();
    let members = (1..=20)
        .map(|i| serde_json::json!({"id": format!("member-{i}"), "name": format!("Member {i}")}))
        .collect::<Vec<_>>();
    let detail: subspace_client_fleet::model::ShipDetail =
        serde_json::from_value(serde_json::json!({
            "id": "aurora-lyra", "available": true, "detailStale": detail_stale,
            "crew": {"people": 20, "busy": 0, "queued": 0, "partial": true},
            "crewMembers": members,
        }))
        .unwrap();
    assert_eq!(detail.crew_members.len(), 20);
    snapshot.ships.insert(detail.ship.id.clone(), detail);
    hub.update(cx, |hub, cx| {
        hub.fleets = [(
            "aurora".to_owned(),
            crate::live::FleetLive::new(live(), Some(&snapshot)),
        )]
        .into();
        cx.notify();
    });
    settle(cx);
    cx
}

#[gpui_kit::test]
fn the_pinned_gateway_partial_roster_is_labelled_in_the_ship_tab(cx: &mut TestAppContext) {
    let cx = partial_roster(cx, false);
    cx.update(|window, cx| {
        window.render_frame(cx);
        let first = window.find("irc-inspector-crew:member-1");
        assert!(first.visible());
        assert!(
            first
                .path()
                .contains(&"inspector-section:Crew · partial roster".into())
        );
        assert!(window.try_find("irc-crew-toggle-roster").is_none());
    });
}

#[gpui_kit::test]
fn a_stale_partial_roster_leaves_the_plain_crew_heading(cx: &mut TestAppContext) {
    let cx = partial_roster(cx, true);
    cx.executor().advance_clock(Duration::from_secs(5));
    settle(cx);
    cx.update(|window, cx| {
        window.render_frame(cx);
        let note = window.find(r#"plain-menu-Name("irc-inspector-crew-none")"#);
        assert!(note.visible());
        assert!(note.path().contains(&"inspector-section:Crew".into()));
        assert!(window.try_find("irc-inspector-crew:member-1").is_none());
    });
}

#[gpui_kit::test]
fn back_to_ship_focuses_the_ship_tab_when_no_crew_row_remains(cx: &mut TestAppContext) {
    let (_, hub, cx) = ship(cx);
    set_fleet(&hub, live(), cx);
    install_fleet_api(cx);
    cx.update(|window, cx| window.click(ROW, cx));
    let mut snapshot = crate::live::tests::snapshot();
    snapshot
        .ships
        .get_mut("aurora-lyra")
        .unwrap()
        .crew_members
        .clear();
    hub.update(cx, |hub, cx| {
        hub.fleets = [(
            "aurora".to_owned(),
            crate::live::FleetLive::new(live(), Some(&snapshot)),
        )]
        .into();
        cx.notify();
    });
    settle(cx);
    cx.update(|window, cx| {
        assert_eq!(window.find(BACK).focused(), Some(true));
        window.press("enter", cx);
        assert_eq!(window.find(SHIP).focused(), Some(true));
        assert!(window.try_find(ROW).is_none());
    });
}

#[gpui_kit::test]
fn focusing_another_buffer_clears_crew_detail(cx: &mut TestAppContext) {
    let (board, hub, cx) = ship(cx);
    set_fleet(&hub, live(), cx);
    install_fleet_api(cx);
    cx.update(|window, cx| window.click(ROW, cx));
    let other = channel("#aurora-starbase");
    inject(
        &hub,
        vec![Event::Joined {
            buffer: other.clone(),
        }],
        cx,
    );
    board.update(cx, |board, cx| {
        assert!(board.inspector_crew.is_some());
        view::reveal(board, &other, cx);
    });
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.dock.focused.as_ref(), Some(&other));
        assert!(board.inspector_crew.is_none());
    });
}
