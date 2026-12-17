//! Shared test harness helpers for live Session Flow integration tests.

use std::cell::RefCell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui_kit::{Entity, Focusable as _, Subscription, TestAppContext, VisualTestContext};
use subspace_client_fleet::{FleetApi, FleetRecord, TokenStore};
use subspace_framework::client_test_support::Mock;
use subspace_framework::core::Secret;
use subspace_framework::dashboard::test_support::ToolbarTestAppContext as _;
use subspace_framework::dashboard::{
    Dashboard as _, DashboardEvent, ReturnPoint, bind_keys, prefs,
};

use super::live_fixtures::{
    FLEET_OVERVIEW_WITH_FLOW, LIVE_ACTIVITY_JSON, LIVE_CREW_ACTIVITY_JSON, LIVE_DIFF_JSON,
    LIVE_FLOW_JSON, LIVE_TRANSCRIPT_JSON,
};
use super::{draw, root};
use crate::SessionFlow;
use crate::model::GraphScope;

pub(super) fn wait_until(
    cx: &mut VisualTestContext,
    mut check: impl FnMut(&mut VisualTestContext) -> bool,
) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        cx.run_until_parked();
        if check(cx) {
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    panic!("timed out waiting for live Session Flow state");
}

pub(super) fn mount_with_fleet<'a>(
    cx: &'a mut TestAppContext,
    records: Vec<FleetRecord>,
    save_token_for: Option<&str>,
) -> (Entity<SessionFlow>, &'a mut VisualTestContext) {
    let api = cx.update(|cx| {
        prefs::init_file(None, cx);
        bind_keys(cx);
        SessionFlow::bind_keys(cx);
        FleetApi::install_new(TokenStore::memory(), records, cx)
    });
    if let Some(fleet_id) = save_token_for {
        let saved = api.update(cx, |fleets, cx| {
            fleets.save_token(fleet_id, Secret::new("fixture-token"), cx)
        });
        assert!(cx.foreground_executor.block_test(saved).is_ok());
    }
    let (board, cx) = cx.mount_toolbar(1280.0, root);
    let handle = board.read_with(cx, |this, cx| this.focus_handle(cx));
    cx.update(|window, cx| window.focus(&handle, cx));
    draw(cx);
    (board, cx)
}

pub(super) fn capture_returns(
    board: &Entity<SessionFlow>,
    cx: &mut VisualTestContext,
) -> (Rc<RefCell<Vec<ReturnPoint>>>, Subscription) {
    let returned = Rc::new(RefCell::new(Vec::new()));
    let capture = Rc::clone(&returned);
    let sub = cx.update(|_, cx| {
        cx.subscribe(board, move |_, event, _| {
            if let DashboardEvent::Return(point) = event {
                capture.borrow_mut().push(point.clone());
            }
        })
    });
    (returned, sub)
}

pub(super) fn bridge_origin() -> ReturnPoint {
    ReturnPoint {
        board: "irc",
        label: "#bridge".into(),
        location: Some("bridge-buffer".into()),
    }
}

pub(super) fn live_mock_server() -> Mock {
    Mock::new(|req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/fleet" => (200, FLEET_OVERVIEW_WITH_FLOW.to_owned()),
        "/api/v1/session-flow" => (200, LIVE_FLOW_JSON.to_owned()),
        "/api/v1/session-flow/sessions/ses_crew_1/transcript" => {
            (200, LIVE_TRANSCRIPT_JSON.to_owned())
        }
        "/api/v1/session-flow/sessions/ses_crew_1/diff" => (200, LIVE_DIFF_JSON.to_owned()),
        "/api/v1/agents/lark/activity" => (200, LIVE_ACTIVITY_JSON.to_owned()),
        "/api/v1/ships/lark/crew/nova/activity" => (200, LIVE_CREW_ACTIVITY_JSON.to_owned()),
        _ => (404, String::new()),
    })
}

pub(super) fn open_external_thread(
    board: &Entity<SessionFlow>,
    origin: &ReturnPoint,
    url: &str,
    expected_thread: &str,
    cx: &mut VisualTestContext,
) {
    board.update(cx, |this, cx| {
        this.arrived_from(Some(origin.clone()), cx);
        assert!(this.open_link(url, cx));
        assert_eq!(
            this.view.scope,
            GraphScope::Thread(expected_thread.to_owned())
        );
    });
    draw(cx);
}
