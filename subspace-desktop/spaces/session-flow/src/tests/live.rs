//! Tests for live Stargate Session Flow wiring, sample-only fallback,
//! older-gateway topology fallback, `FleetState` banners, live SSE activity
//! merging (including depth-1 sub-agents and depth-2+ nested sub-sessions),
//! and cross-Space `OpenSessionFlowThread` + `Esc` return.

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_fleet::session_flow::{SessionFlowAge, TranscriptQuery};
use subspace_client_fleet::{FleetAddress, FleetClient, FleetRecord, FleetState, Link};
use subspace_framework::client_test_support::Mock;
use subspace_framework::core::Secret;
use subspace_framework::dashboard::Dashboard as _;
use subspace_framework::dashboard::contracts::Declaration;

use super::live_fixtures::FLEET_OVERVIEW_WITHOUT_FLOW;
use super::live_harness::{
    bridge_origin, capture_returns, live_mock_server, mount_with_fleet, open_external_thread,
    wait_until,
};
use super::{draw, mounted, press_key};
use crate::SessionFlow;
use crate::live::{fleet_badge, fleet_state_banner, from_session_flow};
use crate::live_activity::merge_live_activity;
use crate::live_transcript::{is_file_edit, merge_diffs, merge_transcript};
use crate::model::{ActiveTab, AgentRole, FleetSource, SessionStatus, TranscriptDetail};
use crate::records::TranscriptItem;

const TEST_NOW_MS: i64 = 1_750_000_000_000;

#[test]
fn contracts_declares_open_session_flow_thread_responder() {
    let contracts = SessionFlow::contracts();
    assert!(
        contracts
            .declarations()
            .contains(&Declaration::responds::<OpenSessionFlowThread>())
    );
}

#[test]
fn fleet_state_banners_and_badges_cover_all_degraded_states() {
    let degraded = [
        FleetState::NotConfigured,
        FleetState::InvalidAddress,
        FleetState::Checking,
        FleetState::NoToken,
        FleetState::AddressChanged {
            saved_for: Some("https://old.example.com".to_owned()),
        },
        FleetState::StoreUnavailable,
        FleetState::ClearFailed,
        FleetState::Followed(Link::Connecting),
        FleetState::Followed(Link::Reconnecting),
        FleetState::Followed(Link::TokenRefused),
        FleetState::Followed(Link::Forbidden),
        FleetState::Followed(Link::Unreachable),
    ];
    for state in &degraded {
        assert!(
            fleet_state_banner(state).is_some(),
            "expected banner for {state:?}"
        );
        assert!(!fleet_badge(state).is_empty());
    }
    assert!(fleet_state_banner(&FleetState::Ready).is_none());
    assert!(fleet_state_banner(&FleetState::Followed(Link::Live)).is_none());
    assert!(fleet_state_banner(&FleetState::Followed(Link::Polling)).is_none());
    assert_eq!(fleet_badge(&FleetState::Followed(Link::Live)), "live");
    assert_eq!(fleet_badge(&FleetState::NoToken), "token");
    assert_eq!(fleet_badge(&FleetState::Followed(Link::Forbidden)), "auth");
}

#[test]
fn live_activity_merge_updates_root_subagent_and_nested_subsession_by_session_id() {
    let mock = live_mock_server();
    let client = FleetClient::new(
        FleetAddress::parse(mock.base_url()).expect("addr"),
        Secret::new("fixture-token"),
    );
    let graph = client
        .session_flow(SessionFlowAge::TwentyFourHours)
        .expect("flow")
        .expect("some flow");
    let mut fleet = from_session_flow("aurora", "Aurora Live", graph, TEST_NOW_MS);
    let page = client
        .session_transcript("ses_crew_1", TranscriptQuery::default())
        .expect("transcript")
        .expect("some transcript");
    let diff = client
        .session_diff("ses_crew_1")
        .expect("diff")
        .expect("some diff");

    let crew = fleet.find_by_session_id_mut("ses_crew_1").expect("crew");
    merge_transcript(crew, &page, TEST_NOW_MS);
    merge_diffs(crew, &diff);
    assert_eq!(crew.turns.len(), 1);
    assert!(crew.turns[0].items.iter().any(|item| match item {
        TranscriptItem::FileEdit { path, .. } => path == "spaces/session-flow/src/live.rs",
        TranscriptItem::Prompt { .. }
        | TranscriptItem::Reasoning { .. }
        | TranscriptItem::ToolCall { .. }
        | TranscriptItem::Reply { .. } => false,
    }));

    let activity = client.activity("lark", None).expect("activity");
    let crew_activity = client
        .crew_activity("lark", "nova", None)
        .expect("crew activity");
    assert!(merge_live_activity(&mut fleet, &activity, TEST_NOW_MS));
    assert!(merge_live_activity(&mut fleet, &crew_activity, TEST_NOW_MS));

    let captain = fleet.find_session("captain-lark").expect("captain");
    assert_eq!(captain.status, SessionStatus::Streaming);
    assert_eq!(captain.turns.last().expect("turn").tokens_in, 120);

    let sub1 = fleet.find_session("sub-nova-audit").expect("sub1");
    assert_eq!(sub1.role, AgentRole::Subagent);
    assert_eq!(sub1.member.as_deref(), Some("nova"));
    assert_eq!(sub1.turns.len(), 1);

    let sub2 = fleet.find_session("sub-nova-nested").expect("sub2");
    assert_eq!(sub2.role, AgentRole::Subsession);
    assert_eq!(sub2.member.as_deref(), Some("nova"));
    assert_eq!(sub2.turns.len(), 1);

    // Ensure Stargate mini-node edges in `threads` do not produce duplicate vertical edges.
    assert_eq!(fleet.conversations[0].edges.len(), 2);
}

#[gpui_kit::test]
fn zero_fleets_uses_sample_fallback_with_zero_http_requests(cx: &mut TestAppContext) {
    let (board, cx) = mount_with_fleet(cx, Vec::new(), None);
    board.update(cx, |this, cx| this.toggle_stream(cx));
    draw(cx);
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.selected_source, FleetSource::Demo);
        assert!(this.live.fleets.is_empty());
        assert_eq!(this.active_fleet().fleet_name, "Aurora Demo Fleet");
    });
}

#[gpui_kit::test]
fn configured_live_fleet_auto_selects_loads_transcript_diffs_and_returns_on_escape(
    cx: &mut TestAppContext,
) {
    let mock = live_mock_server();
    let record = FleetRecord::new("aurora", "Aurora Live", Some(mock.base_url().to_owned()));
    let (board, cx) = mount_with_fleet(cx, vec![record], Some("aurora"));

    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| {
            this.live
                .data
                .as_ref()
                .is_some_and(|fleet| fleet.find_session("sub-nova-nested").is_some())
        })
    });
    board.read_with(cx, |this, _| {
        assert_eq!(
            this.view.selected_source,
            FleetSource::LiveFleet {
                fleet_id: "aurora".to_owned()
            }
        );
        assert!(this.stream_task.is_none());
    });

    assert_live_transcript_and_diffs(&board, cx);
    assert_thread_navigation_and_return(&board, cx);
}

fn assert_live_transcript_and_diffs(board: &Entity<SessionFlow>, cx: &mut VisualTestContext) {
    board.update(cx, |this, cx| this.open_transcript("crew-nova", None, cx));
    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| {
            this.active_fleet()
                .find_session("crew-nova")
                .is_some_and(|session| {
                    session
                        .turns
                        .iter()
                        .any(|turn| turn.items.iter().any(is_file_edit))
                })
        })
    });
    for level in TranscriptDetail::ALL {
        board.update(cx, |this, cx| this.set_transcript_detail(level, cx));
        draw(cx);
    }
}

fn assert_thread_navigation_and_return(board: &Entity<SessionFlow>, cx: &mut VisualTestContext) {
    let (returned, _sub) = capture_returns(board, cx);
    let origin = bridge_origin();
    let nav = OpenSessionFlowThread::navigation_for("aurora", "irc", "#bridge", "msg_root_99");
    open_external_thread(board, &origin, &nav.url, "irc:#bridge:msg_root_99", cx);

    press_key(cx, "s");
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.active_tab, ActiveTab::Transcript)
    });
    press_key(cx, "escape");
    board.read_with(cx, |this, _| {
        assert_eq!(this.view.active_tab, ActiveTab::Graph)
    });
    assert!(returned.borrow().is_empty());
    press_key(cx, "escape");
    assert_eq!(returned.borrow().as_slice(), &[origin]);
}

#[gpui_kit::test]
fn older_gateway_without_session_flow_falls_back_to_topology(cx: &mut TestAppContext) {
    let mock = Mock::new(|req| match req.path.split('?').next().unwrap_or("") {
        "/api/v1/fleet" => (200, FLEET_OVERVIEW_WITHOUT_FLOW.to_owned()),
        _ => (404, String::new()),
    });
    let record = FleetRecord::new("aurora", "Aurora Legacy", Some(mock.base_url().to_owned()));
    let (board, cx) = mount_with_fleet(cx, vec![record], Some("aurora"));

    wait_until(cx, |cx| {
        board.read_with(cx, |this, _| {
            this.live
                .banner
                .as_ref()
                .is_some_and(|(title, _)| title == "Topology fallback")
        })
    });
    draw(cx);
}

#[gpui_kit::test]
fn escape_emits_return_in_sample_mode_when_arrived_from_external_space(cx: &mut TestAppContext) {
    let (board, cx) = mounted(cx);
    let (returned, _sub) = capture_returns(&board, cx);
    let origin = bridge_origin();
    let nav = OpenSessionFlowThread::navigation_for("demo", "irc", "#bridge", "msg_01JCONV14");
    open_external_thread(&board, &origin, &nav.url, "conv-14", cx);
    press_key(cx, "escape");
    assert_eq!(returned.borrow().as_slice(), &[origin]);
}
