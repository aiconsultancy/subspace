//! Live Stargate fleet synchronization, auto-selection, and zero-fleet sample
//! fallback.

use gpui_kit::{Context, Entity};
use subspace_client_fleet::{FleetAccess, FleetApi, FleetClient, FleetState};

use crate::SessionFlow;
use crate::live::fleet_state_banner;
use crate::live_fetch::{maybe_apply_topology_fallback, start_flow_fetch};
use crate::live_snapshot::empty_live_fleet;
use crate::live_state::{LiveFleetEntry, is_auth_denied, reconcile_live_access, reset_live_views};
use crate::live_watch;
use crate::model::FleetSource;

pub(crate) fn refresh(board: &mut SessionFlow, cx: &mut Context<SessionFlow>) {
    board
        .live
        .pending_thread
        .take_if(|pending| !pending.is_current());
    let Some(api) = board.live.api.clone() else {
        return;
    };
    board.live.fleets = collect_fleet_entries(&api, cx);

    if board.live.fleets.is_empty() {
        if board.view.selected_source != FleetSource::Demo {
            switch_to_sample_mode(board, cx);
        }
        return;
    }

    if should_auto_select_live_fleet(board)
        && let Some(target) = preferred_live_fleet_id(&board.live.fleets)
    {
        select_live_fleet(board, &target, cx);
        return;
    }

    if let FleetSource::LiveFleet { fleet_id } = board.view.selected_source.clone() {
        sync_active_live_fleet(board, &fleet_id, &api, cx);
    }
    cx.notify();
}

pub(crate) fn follow(board: &mut SessionFlow, fleet_id: &str, cx: &mut Context<SessionFlow>) {
    board
        .live
        .pending_thread
        .take_if(|pending| pending.request.fleet != fleet_id || !pending.is_current());
    let Some(api) = board.live.api.clone() else {
        return;
    };
    let fleet_name = api
        .read(cx)
        .fleet(fleet_id)
        .map(|item| item.record.name)
        .unwrap_or_else(|| fleet_id.to_owned());
    board.live.clear_live_session_state();
    board.live.data = Some(empty_live_fleet(fleet_id, &fleet_name, "Connecting…"));
    reset_live_views(board, cx);
    board.live.follow = Some(api.update(cx, |fleets, cx| fleets.follow(fleet_id, cx)));
    sync_active_live_fleet(board, fleet_id, &api, cx);
}

pub(crate) fn reload(board: &mut SessionFlow, cx: &mut Context<SessionFlow>) {
    let FleetSource::LiveFleet { fleet_id } = board.view.selected_source.clone() else {
        return;
    };
    let Some(api) = board.live.api.clone() else {
        return;
    };
    board.live.refused_access = None;
    board.live.loaded_flow_key = None;
    board.live.unsupported_fleet = None;
    board.live.last_snapshot_revision = None;
    board.live.transcript_cache.clear();
    sync_active_live_fleet(board, &fleet_id, &api, cx);
}

pub(crate) fn select_live_fleet(
    board: &mut SessionFlow,
    fleet_id: &str,
    cx: &mut Context<SessionFlow>,
) {
    board.stream_task = None;
    board.view.selected_source = FleetSource::LiveFleet {
        fleet_id: fleet_id.to_owned(),
    };
    follow(board, fleet_id, cx);
    cx.notify();
}

fn should_auto_select_live_fleet(board: &SessionFlow) -> bool {
    match &board.view.selected_source {
        FleetSource::Demo => true,
        FleetSource::LiveFleet { fleet_id } => {
            !board.live.fleets.iter().any(|entry| entry.id == *fleet_id)
        }
    }
}

fn switch_to_sample_mode(board: &mut SessionFlow, cx: &mut Context<SessionFlow>) {
    board.live.follow = None;
    board.live.data = None;
    board.live.clear_live_session_state();
    board.view.selected_source = FleetSource::Demo;
    reset_live_views(board, cx);
    board.start_demo_stream(cx);
    cx.notify();
}

fn sync_active_live_fleet(
    board: &mut SessionFlow,
    fleet_id: &str,
    api: &Entity<FleetApi>,
    cx: &mut Context<SessionFlow>,
) {
    let fleets = api.read(cx);
    let fleet_name = fleets
        .fleet(fleet_id)
        .map(|item| item.record.name)
        .unwrap_or_else(|| fleet_id.to_owned());
    let state = fleets.state(fleet_id);
    let supports_flow = fleets.supports_session_flow(fleet_id);
    let feed_rev = fleets.revision();
    let conn_rev = fleets.connection_revision(fleet_id);
    let raw_access = fleets.client_with_access(fleet_id).ok();
    let refused_now = raw_access
        .as_ref()
        .is_some_and(|(_, acc)| board.live.is_refused(fleet_id, acc));
    let blocked = is_auth_denied(&state) || refused_now;
    let client_access = (!blocked).then_some(raw_access).flatten();
    let next_access = (!blocked)
        .then(|| fleets.client_with_access(fleet_id).ok().map(|(_, acc)| acc))
        .flatten();
    reconcile_live_access(
        board,
        (fleet_id, &fleet_name, state.label()),
        next_access,
        cx,
    );

    if let Some(state_banner) = fleet_state_banner(&state) {
        board.live.banner = Some(state_banner);
    } else if !refused_now {
        board.live.banner = None;
    }

    if supports_flow {
        board.live.last_snapshot_revision = None;
        if board.live.unsupported_fleet.as_deref() == Some(fleet_id) {
            board.live.unsupported_fleet = None;
            board.live.loaded_flow_key = None;
        }
    } else if client_access.is_some()
        && maybe_apply_topology_fallback(board, (fleet_id, &fleet_name, feed_rev), api, cx)
    {
        return;
    }

    apply_live_fetch_or_placeholder(
        board,
        (fleet_id, &fleet_name, conn_rev, state.label()),
        client_access,
        cx,
    );

    live_watch::sync_watch(board, api, cx);
}

fn apply_live_fetch_or_placeholder(
    board: &mut SessionFlow,
    (fleet_id, fleet_name, conn_rev, state_label): (&str, &str, u64, &str),
    client_access: Option<(FleetClient, FleetAccess)>,
    cx: &mut Context<SessionFlow>,
) {
    if let Some(client_access) = client_access {
        let key = (fleet_id.to_owned(), board.view.age_filter, conn_rev);
        let unsupported = board.live.unsupported_fleet.as_deref() == Some(fleet_id);
        if !unsupported && board.live.loaded_flow_key.as_ref() != Some(&key) {
            start_flow_fetch(board, key, fleet_name.to_owned(), client_access, cx);
        }
    } else {
        let placeholder = empty_live_fleet(fleet_id, fleet_name, state_label);
        if board.live.data.as_ref() != Some(&placeholder) {
            board.live.data = Some(placeholder);
            board.rebuild_main_graph(cx);
        }
    }
}

fn collect_fleet_entries(
    api: &Entity<FleetApi>,
    cx: &mut Context<SessionFlow>,
) -> Vec<LiveFleetEntry> {
    api.read(cx)
        .fleets()
        .into_iter()
        .map(|info| LiveFleetEntry {
            id: info.record.id,
            name: info.record.name,
            state: info.state,
        })
        .collect()
}

fn preferred_live_fleet_id(entries: &[LiveFleetEntry]) -> Option<String> {
    entries
        .iter()
        .find(|entry| entry.state.is_live() || entry.state == FleetState::Ready)
        .or_else(|| entries.first())
        .map(|entry| entry.id.clone())
}
