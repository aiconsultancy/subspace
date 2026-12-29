//! Regression tests for managed credential rotation during Session Flow reads.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_fleet::{FleetApi, FleetRecord};
use subspace_framework::client_test_support::Mock;
use subspace_framework::core::Secret;

use super::access_and_threads::{counting_live_mock, has_bearer_request};
use super::live_fixtures::{FLEET_OVERVIEW_WITH_FLOW, LIVE_FLOW_JSON, LIVE_TRANSCRIPT_JSON};
use super::live_harness::{mount_with_fleet, wait_for_live_session, wait_until};
use crate::SessionFlow;
use crate::live_sync;
use crate::model::GraphScope;

fn mount_managed_flow<'a>(
    cx: &'a mut TestAppContext,
    mock: &Mock,
) -> (
    Entity<SessionFlow>,
    Entity<FleetApi>,
    &'a mut VisualTestContext,
) {
    let record = FleetRecord::new("aurora", "Aurora Live", Some(mock.base_url().to_owned()));
    let (board, cx) = mount_with_fleet(cx, vec![record], None);
    let api = board.read_with(cx, |this, _| this.live.api.clone().unwrap());
    api.update(cx, |fleets, cx| {
        fleets
            .install_test_session("aurora", Secret::new("old-session"), cx)
            .unwrap()
    });
    wait_for_live_session(&board, "crew-nova", cx);
    (board, api, cx)
}

fn hold_thread_request(
    board: &Entity<SessionFlow>,
    cx: &mut VisualTestContext,
) -> crate::live_fetch::FlowFetchTarget {
    let held = Rc::new(RefCell::new(None));
    let capture = Rc::clone(&held);
    let nav = OpenSessionFlowThread::navigation_for("aurora", "irc", "#bridge", "msg_root_99");
    board.update(cx, |this, cx| {
        this.live.data.as_mut().unwrap().conversations.clear();
        this.live.hold_flow_fetch =
            Some(Box::new(move |target| *capture.borrow_mut() = Some(target)));
        let request = OpenSessionFlowThread::parse(&nav.url).unwrap();
        assert!(crate::live_fetch::open_thread(this, request, cx));
    });
    held.take()
        .expect("thread navigation captured the graph request")
}

fn rotate_session(api: &Entity<FleetApi>, cx: &mut VisualTestContext) {
    api.update(cx, |fleets, cx| {
        fleets
            .install_test_session("aurora", Secret::new("new-session"), cx)
            .unwrap()
    });
}

fn assert_thread_opens_after_rotation(cx: &mut TestAppContext, renew_first: bool) {
    let mock = counting_live_mock(Arc::new(AtomicUsize::new(0)), None);
    let (board, api, cx) = mount_managed_flow(cx, &mock);
    let target = hold_thread_request(&board, cx);
    if renew_first {
        rotate_session(&api, cx);
    }
    board.update(cx, |this, cx| {
        crate::live_fetch::refuse_test_flow_fetch(this, target, cx);
        assert!(this.live.pending_thread.is_some());
    });
    if !renew_first {
        rotate_session(&api, cx);
    }
    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| {
            this.view.scope.thread_id() == Some("irc:#bridge:msg_root_99")
        })
    });
    assert!(has_bearer_request(
        &mock,
        "/api/v1/session-flow?",
        "new-session"
    ));
}

#[gpui_kit::test]
fn an_irc_thread_pending_during_a_stale_graph_refusal_opens_after_renewal(cx: &mut TestAppContext) {
    assert_thread_opens_after_rotation(cx, true);
}

#[gpui_kit::test]
fn an_irc_thread_pending_when_graph_access_is_refused_opens_after_renewal(cx: &mut TestAppContext) {
    assert_thread_opens_after_rotation(cx, false);
}

#[gpui_kit::test]
fn another_account_does_not_inherit_the_pending_thread_for_the_same_fleet(cx: &mut TestAppContext) {
    let mock = counting_live_mock(Arc::new(AtomicUsize::new(0)), None);
    let (board, api, cx) = mount_managed_flow(cx, &mock);
    let target = hold_thread_request(&board, cx);
    board.update(cx, |this, _| {
        let pending = this.live.pending_thread.as_mut().unwrap();
        pending.account = Some(
            pending
                .account
                .map_or(0, |generation| generation.wrapping_add(1)),
        );
    });
    rotate_session(&api, cx);
    board.update(cx, |this, cx| {
        live_sync::refresh(this, cx);
        crate::live_fetch::refuse_test_flow_fetch(this, target, cx);
        assert!(this.live.pending_thread.is_none());
    });
    wait_until(cx, |_| {
        has_bearer_request(&mock, "/api/v1/session-flow?", "new-session")
    });
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.scope, GraphScope::AllSessions)
    });
}

#[gpui_kit::test]
fn a_diff_refusal_after_transcript_renewal_is_attributed_to_the_new_bearer(
    cx: &mut TestAppContext,
) {
    let mock = Mock::new(|req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/fleet" => (200, FLEET_OVERVIEW_WITH_FLOW.to_owned()),
        "/api/v1/session-flow" => (200, LIVE_FLOW_JSON.to_owned()),
        "/api/v1/session-flow/sessions/ses_crew_1/transcript" => {
            (200, LIVE_TRANSCRIPT_JSON.to_owned())
        }
        "/api/v1/session-flow/sessions/ses_crew_1/diff" => (403, String::new()),
        _ => (404, String::new()),
    });
    let (board, api, cx) = mount_managed_flow(cx, &mock);
    let renewal = api.clone();
    board.update(cx, |this, cx| {
        this.live.before_session_diff = Some(Box::new(move |cx| {
            renewal.update(cx, |fleets, cx| {
                fleets
                    .install_test_session("aurora", Secret::new("new-session"), cx)
                    .unwrap()
            });
        }));
        this.open_transcript("crew-nova", None, cx);
    });
    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| this.live.refused_access.is_some())
    });
    assert!(has_bearer_request(
        &mock,
        "/api/v1/session-flow/sessions/ses_crew_1/transcript",
        "old-session"
    ));
    assert!(has_bearer_request(
        &mock,
        "/api/v1/session-flow/sessions/ses_crew_1/diff",
        "new-session"
    ));
    let current = api.read_with(cx, |fleets, _| {
        fleets.client_with_access("aurora").ok().unwrap().1
    });
    board.read_with(cx, |this, _| {
        assert!(this.live.is_refused("aurora", &current));
        assert!(this.live.transcript_cache.is_empty());
    });
}
