//! Lazy durable transcript and bounded unified file-diff loading with
//! generation guards and in-memory per-session cache.

use gpui_kit::{AppContext as _, Context};
use subspace_client_fleet::session_flow::{
    SessionDiff, SessionTranscriptPage, TranscriptDetailParam, TranscriptQuery,
};
use subspace_client_fleet::{Error, FleetAccess};

use crate::SessionFlow;
use crate::live::now_epoch_ms;
use crate::live_activity::merge_live_activity;
use crate::live_state::{
    LiveFleetState, fresh_client_for, handle_auth_refusal, has_live_access, is_auth_denied,
};
use crate::live_transcript::{merge_diffs, merge_transcript};
use crate::live_watch;
use crate::model::{ActiveTab, FleetSource};
use crate::records::FleetData;

const TRANSCRIPT_PAGE_LIMIT: u16 = 50;
const MAX_CACHED_SESSIONS: usize = 32;

pub(crate) struct CachedSessionDetails {
    pub transcript: Option<SessionTranscriptPage>,
    pub diff: Option<SessionDiff>,
}

/// Ensure durable transcript, diffs, and live SSE activity watch are loaded for
/// the active live node when the Transcript tab or Sidebar transcript is open.
pub(crate) fn ensure(board: &mut SessionFlow, cx: &mut Context<SessionFlow>) {
    let FleetSource::LiveFleet { fleet_id } = board.view.selected_source.clone() else {
        board.live.activity_watch = None;
        return;
    };
    if board.live.unsupported_fleet.as_deref() == Some(fleet_id.as_str()) {
        board.live.activity_watch = None;
        return;
    }
    let Some(node_id) = active_detail_node_id(board) else {
        board.live.activity_watch = None;
        return;
    };
    let Some(record) = board
        .live
        .data
        .as_ref()
        .and_then(|fleet| fleet.find_session_arc(&node_id))
    else {
        board.live.activity_watch = None;
        return;
    };

    if record.stream_supported
        && let Some(agent_id) = record.agent_id.as_deref()
    {
        live_watch::ensure_watch(board, &fleet_id, agent_id, record.member.as_deref(), cx);
    } else {
        board.live.activity_watch = None;
    }

    if board.live.transcript_cache.contains_key(&record.session_id)
        || board.live.loading_transcript.as_deref() == Some(record.session_id.as_str())
    {
        return;
    }
    fetch_details(
        board,
        &fleet_id,
        &record.session_id,
        record.diffs_supported,
        cx,
    );
}

/// Re-apply cached durable transcripts, diffs, and active live stream turns
/// onto a freshly refreshed `FleetData`.
pub(crate) fn reapply_cached(live: &LiveFleetState, data: &mut FleetData, now_ms: i64) {
    for (session_id, cached) in &live.transcript_cache {
        let Some(record) = data.find_by_session_id_mut(session_id) else {
            continue;
        };
        if let Some(page) = &cached.transcript {
            merge_transcript(record, page, now_ms);
        }
        if let Some(diff) = &cached.diff {
            merge_diffs(record, diff);
        }
    }
    if let Some(watch) = &live.activity_watch
        && let Some(activity) = watch.join.activity()
    {
        let _ = merge_live_activity(data, activity, now_ms);
    }
}

fn active_detail_node_id(board: &SessionFlow) -> Option<String> {
    match board.view.active_tab {
        ActiveTab::Transcript => board.view.transcript_session_id.clone(),
        ActiveTab::Graph | ActiveTab::Subagents => {
            if board.view.docks.sidebar_summary && board.view.docks.inspector {
                board.view.selected_id.clone()
            } else {
                None
            }
        }
    }
}

struct DetailFetch {
    generation: u64,
    access: FleetAccess,
    fleet_id: String,
    session_id: String,
    diffs_supported: bool,
}

fn fetch_details(
    board: &mut SessionFlow,
    fleet_id: &str,
    session_id: &str,
    diffs_supported: bool,
    cx: &mut Context<SessionFlow>,
) {
    let Some((client, access)) = board.live.api.as_ref().and_then(|api| {
        let fleets = api.read(cx);
        if is_auth_denied(&fleets.state(fleet_id)) {
            return None;
        }
        fleets.client_with_access(fleet_id).ok()
    }) else {
        return;
    };
    if !board.live.matches_access(fleet_id, &access) {
        return;
    }
    board.live.transcript_generation = board.live.transcript_generation.wrapping_add(1);
    let target = DetailFetch {
        generation: board.live.transcript_generation,
        access,
        fleet_id: fleet_id.to_owned(),
        session_id: session_id.to_owned(),
        diffs_supported,
    };
    board.live.loading_transcript = Some(target.session_id.clone());
    board.live.transcript_task = Some(spawn_details_task(target, client, cx));
}

fn spawn_details_task(
    mut target: DetailFetch,
    client: subspace_client_fleet::FleetClient,
    cx: &mut Context<SessionFlow>,
) -> gpui_kit::Task<()> {
    cx.spawn(async move |weak, cx| {
        let sid_bg = target.session_id.clone();
        let transcript = cx
            .background_spawn(async move {
                let query = TranscriptQuery {
                    cursor: None,
                    limit: Some(TRANSCRIPT_PAGE_LIMIT),
                    detail: TranscriptDetailParam::Full,
                };
                client.session_transcript(&sid_bg, query)
            })
            .await;

        let diff_client = weak
            .update(cx, |this, cx| {
                if target.generation != this.live.transcript_generation
                    || !target.diffs_supported
                    || transcript.is_err()
                {
                    return None;
                }
                #[cfg(test)]
                if let Some(before_diff) = this.live.before_session_diff.take() {
                    before_diff(cx);
                }
                fresh_client_for(this, &target.fleet_id, &target.access, cx)
            })
            .ok()
            .flatten();

        let diff = match diff_client {
            Some((diff_client, access)) => {
                // Only a successful transcript reaches this point, so a
                // refusal can only be for the credential used by the diff.
                target.access = access;
                let sid_diff = target.session_id.clone();
                cx.background_spawn(async move { diff_client.session_diff(&sid_diff) })
                    .await
            }
            None => Ok(None),
        };
        _ = weak.update(cx, |this, cx| {
            finish_details(this, target, (transcript, diff), cx);
        });
    })
}

fn finish_details(
    board: &mut SessionFlow,
    target: DetailFetch,
    outcome: (
        Result<Option<SessionTranscriptPage>, Error>,
        Result<Option<SessionDiff>, Error>,
    ),
    cx: &mut Context<SessionFlow>,
) {
    if target.generation != board.live.transcript_generation
        || !has_live_access(board, &target.fleet_id, &target.access, cx)
    {
        return;
    }
    board.live.transcript_task = None;
    board.live.loading_transcript = None;
    let (transcript_res, diff_res) = outcome;
    let auth_refused = matches!(transcript_res, Err(Error::TokenRefused | Error::Forbidden))
        || matches!(diff_res, Err(Error::TokenRefused | Error::Forbidden));
    if auth_refused {
        let name = board
            .live
            .data
            .as_ref()
            .map(|fleet| fleet.fleet_name.clone())
            .unwrap_or_else(|| target.fleet_id.clone());
        handle_auth_refusal(
            board,
            (&target.fleet_id, &name, "Fleet API refused credentials."),
            target.access,
            cx,
        );
        cx.notify();
        return;
    }
    let Ok(page_opt) = transcript_res else {
        cx.notify();
        return;
    };
    let diff_opt = diff_res.ok().flatten();
    let now_ms = now_epoch_ms();
    if let Some(fleet) = board.live.data.as_mut()
        && let Some(record) = fleet.find_by_session_id_mut(&target.session_id)
    {
        if let Some(page) = &page_opt {
            merge_transcript(record, page, now_ms);
        }
        if let Some(diff) = &diff_opt {
            merge_diffs(record, diff);
        }
    }
    store_cached_details(
        &mut board.live.transcript_cache,
        &target.session_id,
        page_opt,
        diff_opt,
    );
    cx.notify();
}

fn store_cached_details(
    cache: &mut std::collections::HashMap<String, CachedSessionDetails>,
    session_id: &str,
    transcript: Option<SessionTranscriptPage>,
    diff: Option<SessionDiff>,
) {
    if transcript.is_none() && diff.is_none() {
        return;
    }
    if cache.len() >= MAX_CACHED_SESSIONS
        && !cache.contains_key(session_id)
        && let Some(evict) = cache.keys().next().cloned()
    {
        cache.remove(&evict);
    }
    cache.insert(
        session_id.to_owned(),
        CachedSessionDetails { transcript, diff },
    );
}
