//! Background `GET /api/v1/session-flow` fetch lifecycle, topology fallback,
//! and pending external thread resolution.

use gpui_kit::{AppContext as _, Context, Entity};
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_fleet::session_flow::SessionFlowGraph;
use subspace_client_fleet::{Error, FleetAccess, FleetApi, FleetClient, FleetSnapshot};

use crate::SessionFlow;
use crate::live::{age_to_wire, from_session_flow, now_epoch_ms};
use crate::live_details;
use crate::live_snapshot::from_fleet_snapshot;
use crate::live_state::{PendingThread, handle_auth_refusal, has_live_access};
use crate::live_sync;
use crate::model::{AgeFilter, FleetSource, GraphScope};
use crate::records::{FleetData, find_thread_by_ref};

const FALLBACK_BANNER_TITLE: &str = "Topology fallback";
const FALLBACK_BANNER_DETAIL: &str = "This Stargate gateway does not enable api.sessionFlow. Showing live fleet topology; enable api.sessionFlow on Stargate for durable transcripts, diffs, and correlated threads.";

pub(crate) struct FlowFetchTarget {
    generation: u64,
    access: FleetAccess,
    fleet_id: String,
    fleet_name: String,
}

pub(crate) fn maybe_apply_topology_fallback(
    board: &mut SessionFlow,
    (fleet_id, fleet_name, feed_rev): (&str, &str, u64),
    api: &Entity<FleetApi>,
    cx: &mut Context<SessionFlow>,
) -> bool {
    if board.live.matches_snapshot_revision(fleet_id, feed_rev) {
        if board.live.unsupported_fleet.as_deref() == Some(fleet_id) {
            board.live.banner = Some((
                FALLBACK_BANNER_TITLE.to_owned(),
                FALLBACK_BANNER_DETAIL.to_owned(),
            ));
            return true;
        }
        return false;
    }
    board.live.last_snapshot_revision = Some((fleet_id.to_owned(), feed_rev));
    let snapshot = api.read(cx).snapshot(fleet_id);
    let has_overview = snapshot
        .as_ref()
        .and_then(|snap| snap.overview.as_ref())
        .is_some();
    if !has_overview {
        return false;
    }
    apply_topology_fallback(board, fleet_id, fleet_name, snapshot.as_ref(), cx);
    true
}

pub(crate) fn apply_topology_fallback(
    board: &mut SessionFlow,
    fleet_id: &str,
    fleet_name: &str,
    snapshot: Option<&FleetSnapshot>,
    cx: &mut Context<SessionFlow>,
) {
    board.live.unsupported_fleet = Some(fleet_id.to_owned());
    board.live.banner = Some((
        FALLBACK_BANNER_TITLE.to_owned(),
        FALLBACK_BANNER_DETAIL.to_owned(),
    ));
    let projected = from_fleet_snapshot(
        fleet_id,
        fleet_name,
        snapshot,
        "Stargate topology (api.sessionFlow not enabled)",
    );
    if board.live.data.as_ref() != Some(&projected) {
        board.live.data = Some(projected);
        board.rebuild_main_graph(cx);
    }
}

pub(crate) fn start_flow_fetch(
    board: &mut SessionFlow,
    key: (String, AgeFilter, u64),
    fleet_name: String,
    client_access: (FleetClient, FleetAccess),
    cx: &mut Context<SessionFlow>,
) {
    let (client, access) = client_access;
    board.live.flow_generation = board.live.flow_generation.wrapping_add(1);
    let target = FlowFetchTarget {
        generation: board.live.flow_generation,
        access,
        fleet_id: key.0.clone(),
        fleet_name,
    };
    let age_wire = age_to_wire(key.1);
    board.live.loaded_flow_key = Some(key);
    #[cfg(test)]
    if let Some(hold) = board.live.hold_flow_fetch.take() {
        hold(target);
        return;
    }

    board.live.flow_task = Some(cx.spawn(async move |weak, cx| {
        let result = cx
            .background_spawn(async move { client.session_flow(age_wire) })
            .await;
        _ = weak.update(cx, |this, cx| {
            finish_flow_fetch(this, target, result, cx);
        });
    }));
}

fn finish_flow_fetch(
    board: &mut SessionFlow,
    target: FlowFetchTarget,
    result: Result<Option<SessionFlowGraph>, Error>,
    cx: &mut Context<SessionFlow>,
) {
    if target.generation != board.live.flow_generation
        || !has_live_access(board, &target.fleet_id, &target.access, cx)
    {
        return;
    }
    board.live.flow_task = None;
    let now_ms = now_epoch_ms();
    match result {
        Ok(Some(graph)) => {
            board.live.unsupported_fleet = None;
            let mut data = from_session_flow(&target.fleet_id, &target.fleet_name, graph, now_ms);
            live_details::reapply_cached(&board.live, &mut data, now_ms);
            board.live.data = Some(data);
            resolve_pending_thread(board, cx);
            board.rebuild_main_graph(cx);
            live_details::ensure(board, cx);
        }
        Ok(None) => {
            board.live.pending_thread = None;
            let snapshot = board
                .live
                .api
                .as_ref()
                .and_then(|api| api.read(cx).snapshot(&target.fleet_id));
            apply_topology_fallback(
                board,
                &target.fleet_id,
                &target.fleet_name,
                snapshot.as_ref(),
                cx,
            );
        }
        Err(error) => {
            let detail = flow_error_message(error);
            if let Error::TokenRefused | Error::Forbidden = error {
                handle_auth_refusal(
                    board,
                    (&target.fleet_id, &target.fleet_name, detail),
                    target.access,
                    cx,
                );
            } else {
                board.live.pending_thread = None;
                board.live.banner =
                    Some(("Session Flow request failed".to_owned(), detail.to_owned()));
            }
        }
    }
    cx.notify();
}

#[cfg(test)]
pub(crate) fn refuse_test_flow_fetch(
    board: &mut SessionFlow,
    target: FlowFetchTarget,
    cx: &mut Context<SessionFlow>,
) {
    finish_flow_fetch(board, target, Err(Error::TokenRefused), cx);
}

pub(crate) fn open_thread(
    board: &mut SessionFlow,
    request: OpenSessionFlowThread,
    cx: &mut Context<SessionFlow>,
) -> bool {
    board.view.nav_history.clear();
    let has_live_fleet = board
        .live
        .fleets
        .iter()
        .any(|entry| entry.id == request.fleet);
    if has_live_fleet {
        let target_id = request.fleet.clone();
        let target_source = FleetSource::LiveFleet {
            fleet_id: target_id.clone(),
        };
        if board.view.selected_source != target_source {
            board.live.pending_thread = Some(PendingThread::new(request));
            live_sync::select_live_fleet(board, &target_id, cx);
            return true;
        }
        if let Some(found) = matching_thread_id(board.active_fleet(), &request) {
            board.live.pending_thread = None;
            isolate_external_thread(board, found, cx);
            return true;
        }
        board.live.pending_thread = Some(PendingThread::new(request));
        live_sync::reload(board, cx);
        return true;
    }

    let Some(found) = matching_thread_id(board.active_fleet(), &request) else {
        return false;
    };
    isolate_external_thread(board, found, cx);
    true
}

fn matching_thread_id(fleet: &FleetData, request: &OpenSessionFlowThread) -> Option<String> {
    find_thread_by_ref(fleet, &request.transport, &request.channel, &request.root)
        .map(|conv| conv.id.clone())
}

fn isolate_external_thread(
    board: &mut SessionFlow,
    thread_id: String,
    cx: &mut Context<SessionFlow>,
) {
    board.view.set_scope(GraphScope::Thread(thread_id));
    board.rebuild_main_graph(cx);
    live_details::ensure(board, cx);
    cx.notify();
}

fn resolve_pending_thread(board: &mut SessionFlow, cx: &mut Context<SessionFlow>) {
    let Some(pending) = board.live.pending_thread.clone() else {
        return;
    };
    let FleetSource::LiveFleet { fleet_id } = &board.view.selected_source else {
        board.live.pending_thread = None;
        return;
    };
    if *fleet_id != pending.request.fleet || !pending.is_current() {
        board.live.pending_thread = None;
        return;
    }
    let Some(data) = board.live.data.as_ref() else {
        return;
    };
    if let Some(found) = matching_thread_id(data, &pending.request) {
        board.live.pending_thread = None;
        board.view.set_scope(GraphScope::Thread(found));
    } else if board.view.age_filter != AgeFilter::All {
        board.view.age_filter = AgeFilter::All;
        live_sync::reload(board, cx);
    } else {
        board.live.pending_thread = None;
        board.live.banner = Some((
            "Thread not found".to_owned(),
            "The requested thread was not found in this fleet's recorded history.".to_owned(),
        ));
    }
}

fn flow_error_message(error: Error) -> &'static str {
    match error {
        Error::TokenRefused => "Fleet API token was refused. Update the token in Settings.",
        Error::Forbidden => "Fleet API denied access to Session Flow (operator token required).",
        Error::Unreachable => "Stargate Fleet API is unreachable.",
        Error::Busy(_) => "Stargate Fleet API is busy. Try reloading shortly.",
        Error::InvalidResponse | Error::UnexpectedStatus(_) | Error::NotFound => {
            "Stargate returned an unexpected response for Session Flow."
        }
        _ => "Could not load Session Flow from Stargate.",
    }
}
