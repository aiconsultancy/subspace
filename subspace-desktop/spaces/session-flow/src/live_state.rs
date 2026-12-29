//! Held state for live Stargate fleet connections, fetched Session Flow data,
//! in-memory session details cache, and active stream watches.

use std::collections::HashMap;

use gpui_kit::{Context, Entity, Subscription, Task};
use subspace_api_client::signed_in_generation;
use subspace_client_fleet::navigation::OpenSessionFlowThread;
use subspace_client_fleet::{FleetAccess, FleetApi, FleetClient, FleetFollow, FleetState, Link};

use crate::SessionFlow;
use crate::live_details::CachedSessionDetails;
use crate::live_snapshot::empty_live_fleet;
use crate::live_watch::LiveActivityWatch;
use crate::model::AgeFilter;
use crate::records::FleetData;

/// Summary of one configured live fleet from `FleetApi`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LiveFleetEntry {
    pub id: String,
    pub name: String,
    pub state: FleetState,
}

#[derive(Clone)]
pub(crate) struct PendingThread {
    pub request: OpenSessionFlowThread,
    pub account: Option<u64>,
}

impl PendingThread {
    pub(crate) fn new(request: OpenSessionFlowThread) -> Self {
        Self {
            request,
            account: signed_in_generation(),
        }
    }

    pub(crate) fn is_current(&self) -> bool {
        self.account == signed_in_generation()
    }
}

/// Live fleet connections, fetched Session Flow dataset, and active stream watches.
pub(crate) struct LiveFleetState {
    pub data: Option<FleetData>,
    pub fleets: Vec<LiveFleetEntry>,
    pub banner: Option<(String, String)>,
    pub loading_transcript: Option<String>,
    pub pending_thread: Option<PendingThread>,
    pub api: Option<Entity<FleetApi>>,
    pub follow: Option<FleetFollow>,
    pub _obs: Option<Subscription>,
    pub flow_generation: u64,
    pub flow_task: Option<Task<()>>,
    #[cfg(test)]
    pub hold_flow_fetch: Option<Box<dyn FnOnce(crate::live_fetch::FlowFetchTarget)>>,
    pub active_access: Option<(String, FleetAccess)>,
    pub refused_access: Option<(String, FleetAccess)>,
    pub loaded_flow_key: Option<(String, AgeFilter, u64)>,
    pub unsupported_fleet: Option<String>,
    pub last_snapshot_revision: Option<(String, u64)>,
    pub transcript_generation: u64,
    pub transcript_task: Option<Task<()>>,
    #[cfg(test)]
    pub before_session_diff: Option<Box<dyn FnOnce(&mut Context<SessionFlow>)>>,
    pub transcript_cache: HashMap<String, CachedSessionDetails>,
    pub activity_watch: Option<LiveActivityWatch>,
}

impl LiveFleetState {
    pub(crate) fn new(api: Option<Entity<FleetApi>>, obs: Option<Subscription>) -> Self {
        Self {
            data: None,
            fleets: Vec::new(),
            banner: None,
            loading_transcript: None,
            pending_thread: None,
            api,
            follow: None,
            _obs: obs,
            flow_generation: 0,
            flow_task: None,
            #[cfg(test)]
            hold_flow_fetch: None,
            active_access: None,
            refused_access: None,
            loaded_flow_key: None,
            unsupported_fleet: None,
            last_snapshot_revision: None,
            transcript_generation: 0,
            transcript_task: None,
            #[cfg(test)]
            before_session_diff: None,
            transcript_cache: HashMap::new(),
            activity_watch: None,
        }
    }

    pub(crate) fn clear_live_session_state(&mut self) {
        self.flow_generation = self.flow_generation.wrapping_add(1);
        self.flow_task = None;
        self.active_access = None;
        self.refused_access = None;
        self.loaded_flow_key = None;
        self.unsupported_fleet = None;
        self.last_snapshot_revision = None;
        self.clear_details_and_watch();
        self.banner = None;
    }

    pub(crate) fn clear_details_and_watch(&mut self) {
        self.transcript_generation = self.transcript_generation.wrapping_add(1);
        self.transcript_task = None;
        self.loading_transcript = None;
        self.transcript_cache.clear();
        self.activity_watch = None;
    }

    pub(crate) fn matches_access(&self, fleet_id: &str, access: &FleetAccess) -> bool {
        self.active_access
            .as_ref()
            .is_some_and(|(id, current)| id == fleet_id && current == access)
    }

    pub(crate) fn is_refused(&self, fleet_id: &str, access: &FleetAccess) -> bool {
        self.refused_access
            .as_ref()
            .is_some_and(|(id, refused)| id == fleet_id && refused.same_credential(access))
    }

    pub(crate) fn matches_snapshot_revision(&self, fleet_id: &str, revision: u64) -> bool {
        self.last_snapshot_revision
            .as_ref()
            .is_some_and(|(id, rev)| id == fleet_id && *rev == revision)
    }

    pub(crate) fn has_live_session_activity(&self) -> bool {
        self.flow_task.is_some()
            || self.transcript_task.is_some()
            || !self.transcript_cache.is_empty()
            || self.activity_watch.is_some()
    }
}

/// Return `true` when the shared fleet feed reports a confirmed credential refusal.
pub(crate) fn is_auth_denied(state: &FleetState) -> bool {
    matches!(
        state,
        FleetState::Followed(Link::TokenRefused | Link::Forbidden)
    )
}

/// Clear all rendered graphs, caches, watches, and in-flight requests after a
/// confirmed 401/403 refusal, and block restoring `refused` until credentials change
/// or the user explicitly reloads.
pub(crate) fn handle_auth_refusal(
    board: &mut SessionFlow,
    (fleet_id, fleet_name, detail): (&str, &str, &str),
    refused: FleetAccess,
    cx: &mut Context<SessionFlow>,
) {
    let superseded = board
        .live
        .api
        .as_ref()
        .and_then(|api| api.read(cx).client_with_access(fleet_id).ok())
        .is_some_and(|(_, current)| current == refused && !current.same_credential(&refused));
    if superseded {
        board.live.loaded_flow_key = None;
        board.live.activity_watch = None;
        crate::live_sync::refresh(board, cx);
        return;
    }
    board
        .live
        .pending_thread
        .take_if(|pending| !pending.is_current() || pending.request.fleet != fleet_id);
    board.live.clear_live_session_state();
    board.live.refused_access = Some((fleet_id.to_owned(), refused));
    board.live.data = Some(empty_live_fleet(fleet_id, fleet_name, detail));
    board.live.banner = Some((
        "Session Flow authentication failed".to_owned(),
        detail.to_owned(),
    ));
    reset_live_views(board, cx);
}

/// Reset both graph canvases and open sub-view navigation state after losing or
/// switching fleet access so no stale session cards remain visible.
pub(crate) fn reset_live_views(board: &mut SessionFlow, cx: &mut Context<SessionFlow>) {
    let source = board.view.selected_source.clone();
    board.view.reset_for_source(source);
    board.view.selected_id = None;
    board
        .canvases
        .subagents
        .set_graph(Vec::new(), Vec::new(), None, cx);
    board.rebuild_main_graph(cx);
}

/// Return a ready `FleetClient` only if `board` and `FleetApi` still grant the
/// exact `FleetAccess` (address and credential revision) for `fleet_id`.
pub(crate) fn fresh_client_for(
    board: &SessionFlow,
    fleet_id: &str,
    access: &FleetAccess,
    cx: &Context<SessionFlow>,
) -> Option<(FleetClient, FleetAccess)> {
    if !board.live.matches_access(fleet_id, access) {
        return None;
    }
    let fleets = board.live.api.as_ref()?.read(cx);
    if is_auth_denied(&fleets.state(fleet_id)) {
        return None;
    }
    let (client, current) = fleets.client_with_access(fleet_id).ok()?;
    if board.live.is_refused(fleet_id, &current) {
        return None;
    }
    (current == *access).then_some((client, current))
}

/// Return `true` only if `board` and `FleetApi` still grant `access`.
pub(crate) fn has_live_access(
    board: &SessionFlow,
    fleet_id: &str,
    access: &FleetAccess,
    cx: &Context<SessionFlow>,
) -> bool {
    fresh_client_for(board, fleet_id, access, cx).is_some()
}

/// Clear cached data, watches, both canvases, and in-flight generations whenever
/// `fleet_id`'s `FleetAccess` (address or credential revision) is revoked or replaced.
pub(crate) fn reconcile_live_access(
    board: &mut SessionFlow,
    (fleet_id, fleet_name, state_label): (&str, &str, &str),
    next_access: Option<FleetAccess>,
    cx: &mut Context<SessionFlow>,
) {
    let changed = match (&board.live.active_access, &next_access) {
        (Some((id, current)), Some(next)) => id != fleet_id || current != next,
        (None, None) => false,
        _ => true,
    };
    if !changed && (next_access.is_some() || !board.live.has_live_session_activity()) {
        return;
    }
    let had_access = board.live.active_access.is_some();
    board.live.clear_live_session_state();
    board.live.active_access = next_access.map(|access| (fleet_id.to_owned(), access));
    if had_access {
        board.live.data = Some(empty_live_fleet(fleet_id, fleet_name, state_label));
        reset_live_views(board, cx);
    }
}
