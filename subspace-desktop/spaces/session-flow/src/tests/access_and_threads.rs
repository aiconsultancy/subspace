//! Regression tests for credential revocation/replacement invalidation (including
//! gateway feed refusals and Sub-agents canvas cleanup) and strict thread turn
//! attribution in `ThreadOnly` vs `FullSession` views.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_fleet::{FleetAccess, FleetApi, FleetRecord, FleetState, Link};
use subspace_framework::client_test_support::Mock;
use subspace_framework::core::Secret;

use super::draw;
use super::live_fixtures::{
    FLEET_OVERVIEW_WITH_FLOW, LIVE_DIFF_JSON, LIVE_FLOW_JSON, LIVE_TRANSCRIPT_JSON,
};
use super::live_harness::{
    load_fleet_with_details, mount_aurora_live, mount_with_fleet, wait_for_live_session, wait_until,
};
use super::thread_fixtures::{
    TWO_THREAD_ACTIVITY_JSON, TWO_THREAD_FLOW_JSON, TWO_THREAD_TRANSCRIPT_JSON,
};
use crate::SessionFlow;
use crate::live_activity::merge_live_activity;
use crate::live_state::{fresh_client_for, has_live_access};
use crate::live_sync;
use crate::model::{ActiveTab, FleetSource, GraphScope, TranscriptScope};
use crate::transcript::select_turns;

const TEST_NOW_MS: i64 = 1_750_000_000_000;

fn counting_live_mock(
    diff_calls: Arc<AtomicUsize>,
    refuse_events: Option<Arc<AtomicBool>>,
) -> Mock {
    Mock::new(move |req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/fleet" => {
            if refuse_events
                .as_ref()
                .is_some_and(|flag| flag.load(Ordering::Acquire))
            {
                (401, String::new())
            } else {
                (200, FLEET_OVERVIEW_WITH_FLOW.to_owned())
            }
        }
        "/api/v1/events" => {
            if let Some(flag) = refuse_events.as_ref() {
                let deadline = Instant::now() + Duration::from_secs(5);
                while !flag.load(Ordering::Acquire) && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                if flag.load(Ordering::Acquire) {
                    (401, String::new())
                } else {
                    (404, String::new())
                }
            } else {
                (404, String::new())
            }
        }
        "/api/v1/session-flow" => (200, LIVE_FLOW_JSON.to_owned()),
        "/api/v1/session-flow/sessions/ses_crew_1/transcript" => {
            (200, LIVE_TRANSCRIPT_JSON.to_owned())
        }
        "/api/v1/session-flow/sessions/ses_crew_1/diff" => {
            diff_calls.fetch_add(1, Ordering::SeqCst);
            (200, LIVE_DIFF_JSON.to_owned())
        }
        _ => (404, String::new()),
    })
}

fn has_bearer_request(mock: &Mock, prefix: &str, token: &str) -> bool {
    let header = ("authorization".to_owned(), format!("Bearer {token}"));
    mock.requests()
        .iter()
        .any(|req| req.path.starts_with(prefix) && req.headers.contains(&header))
}

fn assert_cleared_views(board: &Entity<SessionFlow>, cx: &mut VisualTestContext) {
    board.read_with(cx, |this, cx| {
        assert!(this.live.active_access.is_none());
        assert!(this.live.transcript_cache.is_empty());
        assert!(this.live.activity_watch.is_none());
        assert_eq!(this.view.active_tab, ActiveTab::Graph);
        assert!(this.view.subagents_parent_id.is_none());
        assert!(this.view.transcript_session_id.is_none());
        assert_eq!(this.canvases.subagents.summary_counts(cx).0, 0);
        assert!(
            this.live
                .data
                .as_ref()
                .is_none_or(|fleet| fleet.find_session("crew-nova").is_none())
        );
    });
}

#[gpui_kit::test]
fn clearing_token_invalidates_reads_subagents_canvas_and_followup_diff(cx: &mut TestAppContext) {
    let diff_calls = Arc::new(AtomicUsize::new(0));
    let mock = counting_live_mock(Arc::clone(&diff_calls), None);
    let (board, api, cx) = mount_aurora_live(cx, mock.base_url());

    board.update(cx, |this, cx| this.open_subagents("crew-nova", None, cx));
    board.read_with(cx, |this, cx| {
        assert_eq!(this.view.active_tab, ActiveTab::Subagents);
        assert!(this.canvases.subagents.summary_counts(cx).0 > 0);
    });

    let old_access = api
        .read_with(cx, |fleets, _| fleets.client_with_access("aurora").ok())
        .expect("ready access")
        .1;
    let (old_flow_gen, old_transcript_gen) = board.update(cx, |this, cx| {
        assert!(has_live_access(this, "aurora", &old_access, cx));
        live_sync::reload(this, cx);
        this.open_transcript("crew-nova", None, cx);
        (this.live.flow_generation, this.live.transcript_generation)
    });

    let cleared = api.update(cx, |fleets, cx| fleets.clear_token("aurora", cx));
    assert!(cx.foreground_executor.block_test(cleared).is_ok());
    board.update(cx, |this, cx| {
        assert!(fresh_client_for(this, "aurora", &old_access, cx).is_none());
        assert!(!has_live_access(this, "aurora", &old_access, cx));
    });
    draw(cx);

    assert_eq!(diff_calls.load(Ordering::SeqCst), 0);
    assert_cleared_views(&board, cx);
    board.read_with(cx, |this, _| {
        assert_ne!(this.live.flow_generation, old_flow_gen);
        assert_ne!(this.live.transcript_generation, old_transcript_gen);
    });
}

fn open_crew_views_and_access(
    board: &Entity<SessionFlow>,
    api: &Entity<FleetApi>,
    cx: &mut VisualTestContext,
) -> FleetAccess {
    board.update(cx, |this, cx| this.open_subagents("crew-nova", None, cx));
    board.update(cx, |this, cx| this.open_transcript("crew-nova", None, cx));
    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| !this.live.transcript_cache.is_empty())
    });
    api.read_with(cx, |fleets, _| fleets.client_with_access("aurora").ok())
        .expect("ready access")
        .1
}

#[gpui_kit::test]
fn gateway_feed_token_refusal_clears_graph_subagents_and_cache(cx: &mut TestAppContext) {
    let refuse = Arc::new(AtomicBool::new(false));
    let mock = counting_live_mock(Arc::new(AtomicUsize::new(0)), Some(Arc::clone(&refuse)));
    let (board, api, cx) = mount_aurora_live(cx, mock.base_url());
    let old_access = open_crew_views_and_access(&board, &api, cx);

    refuse.store(true, Ordering::Release);
    wait_until(cx, |cx| {
        api.read_with(cx, |fleets, _| {
            fleets.state("aurora") == FleetState::Followed(Link::TokenRefused)
        })
    });
    draw(cx);

    board.update(cx, |this, cx| {
        assert!(fresh_client_for(this, "aurora", &old_access, cx).is_none());
    });
    assert_cleared_views(&board, cx);
}

#[gpui_kit::test]
fn replacing_token_clears_subagents_and_cache_then_reloads(cx: &mut TestAppContext) {
    let mock = counting_live_mock(Arc::new(AtomicUsize::new(0)), None);
    let (board, api, cx) = mount_aurora_live(cx, mock.base_url());
    let old_access = open_crew_views_and_access(&board, &api, cx);

    let replaced = api.update(cx, |fleets, cx| {
        fleets.save_token("aurora", Secret::new("replacement-token"), cx)
    });
    assert!(cx.foreground_executor.block_test(replaced).is_ok());
    board.update(cx, |this, cx| {
        assert!(fresh_client_for(this, "aurora", &old_access, cx).is_none());
    });

    wait_for_live_session(&board, "crew-nova", cx);
    board.read_with(cx, |this, cx| {
        assert_eq!(this.view.active_tab, ActiveTab::Graph);
        assert_eq!(this.canvases.subagents.summary_counts(cx).0, 0);
    });
    board.update(cx, |this, cx| this.open_transcript("crew-nova", None, cx));
    wait_until(cx, |_| {
        has_bearer_request(&mock, "/api/v1/session-flow?", "replacement-token")
            && has_bearer_request(
                &mock,
                "/api/v1/session-flow/sessions/ses_crew_1/transcript",
                "replacement-token",
            )
            && has_bearer_request(
                &mock,
                "/api/v1/session-flow/sessions/ses_crew_1/diff",
                "replacement-token",
            )
    });
}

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
        fleets.install_test_session("aurora", Secret::new("old-session"), cx)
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
        fleets.install_test_session("aurora", Secret::new("new-session"), cx)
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
                fleets.install_test_session("aurora", Secret::new("new-session"), cx)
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

fn two_thread_mock() -> Mock {
    Mock::new(|req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/session-flow" => (200, TWO_THREAD_FLOW_JSON.to_owned()),
        "/api/v1/session-flow/sessions/ses_lark/transcript" => {
            (200, TWO_THREAD_TRANSCRIPT_JSON.to_owned())
        }
        "/api/v1/session-flow/sessions/ses_lark/diff" => (200, LIVE_DIFF_JSON.to_owned()),
        "/api/v1/agents/lark/activity" => (200, TWO_THREAD_ACTIVITY_JSON.to_owned()),
        _ => (404, String::new()),
    })
}

#[gpui_kit::test]
fn thread_only_hides_other_threads_missing_threads_live_turns_and_diffs(cx: &mut TestAppContext) {
    let mock = two_thread_mock();
    let (client, mut fleet) = load_fleet_with_details(mock.base_url(), "ses_lark", TEST_NOW_MS);
    assert_eq!(
        fleet
            .find_session("captain-lark")
            .expect("captain")
            .thread_id,
        None
    );
    let live = client.activity("lark", None).expect("activity");
    assert!(merge_live_activity(&mut fleet, &live, TEST_NOW_MS));

    let captain = fleet.find_session("captain-lark").expect("captain");
    let in_a = select_turns(captain, Some("thread-a"), TranscriptScope::ThreadOnly);
    assert_eq!(in_a.len(), 1);
    assert_eq!(in_a[0].1.id, "turn-a");
    assert!(select_turns(captain, Some("thread-b"), TranscriptScope::ThreadOnly).is_empty());
    assert!(
        select_turns(
            captain,
            Some("aged-out-thread"),
            TranscriptScope::ThreadOnly
        )
        .is_empty()
    );
    assert_eq!(
        select_turns(
            captain,
            Some("aged-out-thread"),
            TranscriptScope::FullSession
        )
        .len(),
        4
    );

    let (board, cx) = mount_with_fleet(cx, Vec::new(), None);
    board.update(cx, |this, cx| {
        fleet.conversations.retain(|conv| conv.id != "thread-b");
        this.live.data = Some(fleet);
        this.view.selected_source = FleetSource::LiveFleet {
            fleet_id: "aurora".to_owned(),
        };
        this.select_scope(GraphScope::Thread("thread-b".to_owned()), cx);
        this.focus_node("captain-lark", None, cx);
        assert!(this.active_thread().is_none());
        assert_eq!(this.view.scope.thread_id(), Some("thread-b"));
    });
    draw(cx);
    board.update(cx, |this, cx| {
        this.open_transcript("captain-lark", None, cx)
    });
    draw(cx);
}
