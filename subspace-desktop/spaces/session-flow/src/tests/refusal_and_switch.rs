//! Regression tests for cross-fleet switching cleanup and direct HTTP 401/403
//! refusal handling on follow-up diff requests while the shared feed stays open.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use gpui_kit::TestAppContext;
use subspace_client_fleet::FleetRecord;
use subspace_framework::client_test_support::Mock;
use subspace_framework::core::Secret;

use super::draw;
use super::live_fixtures::{
    FLEET_OVERVIEW_WITH_FLOW, LIVE_DIFF_JSON, LIVE_FLOW_JSON, LIVE_TRANSCRIPT_JSON,
};
use super::live_harness::{mount_aurora_live, mount_with_fleet, wait_for_live_session, wait_until};
use crate::live_sync;
use crate::model::{ActiveTab, AgeFilter, FleetSource};

fn flow_status_mock(flow_status: u16, flow_body: &'static str) -> Mock {
    Mock::new(move |req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/fleet" => (200, FLEET_OVERVIEW_WITH_FLOW.to_owned()),
        "/api/v1/session-flow" => (flow_status, flow_body.to_owned()),
        _ => (404, String::new()),
    })
}

fn diff_refusal_mock(refuse_diff: Arc<AtomicBool>) -> Mock {
    Mock::new(move |req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/fleet" => (200, FLEET_OVERVIEW_WITH_FLOW.to_owned()),
        "/api/v1/session-flow" => (200, LIVE_FLOW_JSON.to_owned()),
        "/api/v1/session-flow/sessions/ses_crew_1/transcript" => {
            (200, LIVE_TRANSCRIPT_JSON.to_owned())
        }
        "/api/v1/session-flow/sessions/ses_crew_1/diff" => {
            if refuse_diff.load(Ordering::Acquire) {
                (401, String::new())
            } else {
                (200, LIVE_DIFF_JSON.to_owned())
            }
        }
        _ => (404, String::new()),
    })
}

#[gpui_kit::test]
fn switching_live_fleets_clears_previous_fleet_graph_when_destination_fails(
    cx: &mut TestAppContext,
) {
    let aurora_mock = flow_status_mock(200, LIVE_FLOW_JSON);
    let cygnus_mock = flow_status_mock(503, "");
    let records = vec![
        FleetRecord::new("aurora", "Aurora", Some(aurora_mock.base_url().to_owned())),
        FleetRecord::new("cygnus", "Cygnus", Some(cygnus_mock.base_url().to_owned())),
    ];
    let (board, cx) = mount_with_fleet(cx, records, Some("aurora"));
    let api = board.read_with(cx, |this, _| this.live.api.clone().expect("api"));
    let saved_cygnus = api.update(cx, |fleets, cx| {
        fleets.save_token("cygnus", Secret::new("cygnus-token"), cx)
    });
    assert!(cx.foreground_executor.block_test(saved_cygnus).is_ok());

    wait_for_live_session(&board, "crew-nova", cx);
    board.update(cx, |this, cx| this.set_age_filter(AgeFilter::All, cx));
    wait_for_live_session(&board, "crew-nova", cx);
    board.update(cx, |this, cx| this.open_subagents("crew-nova", None, cx));
    board.read_with(cx, |this, cx| {
        assert!(this.canvases.graph.summary_counts(cx).0 > 0);
        assert!(this.canvases.subagents.summary_counts(cx).0 > 0);
    });

    board.update(cx, |this, cx| {
        live_sync::select_live_fleet(this, "cygnus", cx)
    });
    wait_until(cx, |cx| {
        cygnus_mock
            .requests()
            .iter()
            .any(|req| req.path.starts_with("/api/v1/session-flow"))
            && board.read_with(cx, |this, _| this.live.flow_task.is_none())
    });
    draw(cx);

    board.read_with(cx, |this, cx| {
        assert_eq!(
            this.view.selected_source,
            FleetSource::LiveFleet {
                fleet_id: "cygnus".to_owned()
            }
        );
        assert_eq!(this.view.active_tab, ActiveTab::Graph);
        assert_eq!(this.canvases.graph.summary_counts(cx).0, 0);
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
fn direct_diff_401_purges_graph_blocks_caching_and_reloads_on_new_token(cx: &mut TestAppContext) {
    let refuse_diff = Arc::new(AtomicBool::new(true));
    let mock = diff_refusal_mock(Arc::clone(&refuse_diff));
    let (board, api, cx) = mount_aurora_live(cx, mock.base_url());
    board.update(cx, |this, cx| this.set_age_filter(AgeFilter::All, cx));
    wait_for_live_session(&board, "crew-nova", cx);

    let prev_flow_gen = board.update(cx, |this, cx| {
        assert!(this.canvases.graph.summary_counts(cx).0 > 0);
        this.open_subagents("crew-nova", None, cx);
        let flow_gen = this.live.flow_generation;
        this.open_transcript("crew-nova", None, cx);
        flow_gen
    });

    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| this.live.refused_access.is_some())
    });
    board.update(cx, live_sync::refresh);
    draw(cx);

    board.read_with(cx, |this, cx| {
        assert!(this.live.active_access.is_none());
        assert!(this.live.refused_access.is_some());
        assert_ne!(this.live.flow_generation, prev_flow_gen);
        assert!(this.live.transcript_cache.is_empty());
        assert!(this.live.activity_watch.is_none());
        assert_eq!(this.view.active_tab, ActiveTab::Graph);
        assert_eq!(this.canvases.graph.summary_counts(cx).0, 0);
        assert_eq!(this.canvases.subagents.summary_counts(cx).0, 0);
        assert!(this.live.banner.is_some());
    });

    refuse_diff.store(false, Ordering::Release);
    let replaced = api.update(cx, |fleets, cx| {
        fleets.save_token("aurora", Secret::new("fresh-token"), cx)
    });
    assert!(cx.foreground_executor.block_test(replaced).is_ok());
    wait_for_live_session(&board, "crew-nova", cx);
    board.read_with(cx, |this, cx| {
        assert!(this.live.refused_access.is_none());
        assert!(this.canvases.graph.summary_counts(cx).0 > 0);
    });
}
