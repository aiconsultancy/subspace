//! Lazy durable transcript and bounded unified file-diff loading with
//! generation guards and in-memory per-session cache.

use gpui_kit::{AppContext as _, Context};
use subspace_client_fleet::Error;
use subspace_client_fleet::session_flow::{
    SessionDiff, SessionTranscriptPage, TranscriptDetailParam, TranscriptQuery,
};

use crate::SessionFlow;
use crate::live::now_epoch_ms;
use crate::live_activity::merge_live_activity;
use crate::live_state::LiveFleetState;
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
        .and_then(|fleet| fleet.find_session(&node_id))
        .cloned()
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

fn fetch_details(
    board: &mut SessionFlow,
    fleet_id: &str,
    session_id: &str,
    diffs_supported: bool,
    cx: &mut Context<SessionFlow>,
) {
    let Some(api) = &board.live.api else {
        return;
    };
    let Ok(client) = api.read(cx).client(fleet_id) else {
        return;
    };
    board.live.transcript_generation = board.live.transcript_generation.wrapping_add(1);
    let generation = board.live.transcript_generation;
    let sid = session_id.to_owned();
    board.live.loading_transcript = Some(sid.clone());

    board.live.transcript_task = Some(cx.spawn(async move |weak, cx| {
        let sid_bg = sid.clone();
        let outcome = cx
            .background_spawn(async move {
                let query = TranscriptQuery {
                    cursor: None,
                    limit: Some(TRANSCRIPT_PAGE_LIMIT),
                    detail: TranscriptDetailParam::Full,
                };
                let transcript = client.session_transcript(&sid_bg, query);
                let diff = if diffs_supported {
                    client.session_diff(&sid_bg).ok().flatten()
                } else {
                    None
                };
                (transcript, diff)
            })
            .await;
        _ = weak.update(cx, |this, cx| {
            finish_details(this, generation, &sid, outcome, cx);
        });
    }));
}

fn finish_details(
    board: &mut SessionFlow,
    generation: u64,
    session_id: &str,
    outcome: (
        Result<Option<SessionTranscriptPage>, Error>,
        Option<SessionDiff>,
    ),
    cx: &mut Context<SessionFlow>,
) {
    if generation != board.live.transcript_generation {
        return;
    }
    board.live.transcript_task = None;
    board.live.loading_transcript = None;
    let (transcript_res, diff_opt) = outcome;
    let Ok(page_opt) = transcript_res else {
        cx.notify();
        return;
    };
    let now_ms = now_epoch_ms();
    if let Some(fleet) = board.live.data.as_mut()
        && let Some(record) = fleet.find_by_session_id_mut(session_id)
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
        session_id,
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
