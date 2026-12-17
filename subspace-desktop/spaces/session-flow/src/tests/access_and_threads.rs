//! Regression tests for credential revocation/replacement invalidation and
//! strict thread turn attribution in `ThreadOnly` vs `FullSession` views.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use gpui_kit::TestAppContext;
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
use crate::live_activity::merge_live_activity;
use crate::live_state::{fresh_client_for, has_live_access};
use crate::live_sync;
use crate::model::{FleetSource, GraphScope, TranscriptScope};
use crate::transcript::select_turns;

const TEST_NOW_MS: i64 = 1_750_000_000_000;

fn counting_live_mock(diff_calls: Arc<AtomicUsize>) -> Mock {
    Mock::new(move |req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/fleet" => (200, FLEET_OVERVIEW_WITH_FLOW.to_owned()),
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

#[gpui_kit::test]
fn clearing_token_invalidates_in_flight_reads_cache_and_followup_diff(cx: &mut TestAppContext) {
    let diff_calls = Arc::new(AtomicUsize::new(0));
    let mock = counting_live_mock(Arc::clone(&diff_calls));
    let (board, api, cx) = mount_aurora_live(cx, mock.base_url());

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
    board.read_with(cx, |this, _| {
        assert!(this.live.active_access.is_none());
        assert_ne!(this.live.flow_generation, old_flow_gen);
        assert_ne!(this.live.transcript_generation, old_transcript_gen);
        assert!(this.live.transcript_cache.is_empty());
        assert!(this.live.activity_watch.is_none());
        assert!(
            this.live
                .data
                .as_ref()
                .is_none_or(|fleet| fleet.find_session("crew-nova").is_none())
        );
    });
}

#[gpui_kit::test]
fn replacing_token_clears_cached_details_and_reloads_with_new_credentials(cx: &mut TestAppContext) {
    let mock = counting_live_mock(Arc::new(AtomicUsize::new(0)));
    let (board, api, cx) = mount_aurora_live(cx, mock.base_url());

    board.update(cx, |this, cx| this.open_transcript("crew-nova", None, cx));
    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| !this.live.transcript_cache.is_empty())
    });

    let old_access = api
        .read_with(cx, |fleets, _| fleets.client_with_access("aurora").ok())
        .expect("old access")
        .1;
    let replaced = api.update(cx, |fleets, cx| {
        fleets.save_token("aurora", Secret::new("replacement-token"), cx)
    });
    assert!(cx.foreground_executor.block_test(replaced).is_ok());
    board.update(cx, |this, cx| {
        assert!(fresh_client_for(this, "aurora", &old_access, cx).is_none());
    });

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
    wait_for_live_session(&board, "crew-nova", cx);
    board.read_with(cx, |this, _| {
        assert!(!this.live.transcript_cache.is_empty())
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
fn thread_only_hides_other_threads_live_turns_and_session_diffs(cx: &mut TestAppContext) {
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
    let in_a = select_turns(
        captain,
        Some(&fleet.conversations[0]),
        TranscriptScope::ThreadOnly,
    );
    assert_eq!(in_a.len(), 1);
    assert_eq!(in_a[0].1.id, "turn-a");
    assert!(
        select_turns(
            captain,
            Some(&fleet.conversations[1]),
            TranscriptScope::ThreadOnly
        )
        .is_empty()
    );
    assert_eq!(
        select_turns(
            captain,
            Some(&fleet.conversations[1]),
            TranscriptScope::FullSession
        )
        .len(),
        4
    );

    let (board, cx) = mount_with_fleet(cx, Vec::new(), None);
    board.update(cx, |this, cx| {
        this.live.data = Some(fleet);
        this.view.selected_source = FleetSource::LiveFleet {
            fleet_id: "aurora".to_owned(),
        };
        this.select_scope(GraphScope::Thread("thread-b".to_owned()), cx);
        this.focus_node("captain-lark", None, cx);
    });
    draw(cx);
    board.update(cx, |this, cx| {
        this.open_transcript("captain-lark", None, cx)
    });
    draw(cx);
}
