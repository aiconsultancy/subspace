//! Pure projection of Stargate Session Flow wire DTOs (`SessionFlowGraph`) and
//! `FleetState` status banners into Session Flow's UI model.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use subspace_client_fleet::session_flow::{
    SessionFlowAge, SessionFlowEdge, SessionFlowEdgeKind, SessionFlowGraph, SessionFlowNode,
    SessionFlowRole, SessionFlowStatus, SessionFlowThread, SessionFlowTransport,
};
use subspace_client_fleet::{FleetState, Link};

use crate::model::{AgeFilter, AgentRole, FleetSource, SessionStatus};
use crate::records::{ConversationEdge, ConversationThread, FleetData, SessionRecord};
use crate::source_thread::{ThreadRef, ThreadTransport};

const MS_PER_MINUTE: i64 = 60_000;
const SUBSESSION_MIN_DEPTH: u32 = 2;

const AGE_WIRE_TABLE: [(AgeFilter, SessionFlowAge); 5] = [
    (AgeFilter::OneHour, SessionFlowAge::OneHour),
    (AgeFilter::SixHours, SessionFlowAge::SixHours),
    (AgeFilter::TwentyFourHours, SessionFlowAge::TwentyFourHours),
    (AgeFilter::SevenDays, SessionFlowAge::SevenDays),
    (AgeFilter::All, SessionFlowAge::All),
];

/// Current wall-clock time as Unix epoch milliseconds.
pub(crate) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| {
            i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
        })
}

/// Convert a UI [`AgeFilter`] into the wire `age` query parameter.
pub(crate) fn age_to_wire(filter: AgeFilter) -> SessionFlowAge {
    AGE_WIRE_TABLE
        .iter()
        .find(|(ui, _)| *ui == filter)
        .map_or(SessionFlowAge::TwentyFourHours, |(_, wire)| *wire)
}

/// Compute elapsed whole minutes from `timestamp_ms` relative to `now_ms`.
pub(crate) fn age_minutes_from_ms(timestamp_ms: Option<i64>, now_ms: i64) -> u32 {
    let Some(ts) = timestamp_ms else {
        return 0;
    };
    let elapsed_ms = now_ms.saturating_sub(ts).max(0);
    u32::try_from(elapsed_ms / MS_PER_MINUTE).unwrap_or(u32::MAX)
}

/// Map a wire [`SessionFlowStatus`] into the UI [`SessionStatus`].
pub(crate) fn map_flow_status(status: SessionFlowStatus) -> SessionStatus {
    match status {
        SessionFlowStatus::Streaming => SessionStatus::Streaming,
        SessionFlowStatus::Active => SessionStatus::Active,
        SessionFlowStatus::Queued => SessionStatus::Queued,
        SessionFlowStatus::Completed => SessionStatus::Completed,
        SessionFlowStatus::Idle | SessionFlowStatus::Unknown => SessionStatus::Idle,
        SessionFlowStatus::Failed => SessionStatus::Failed,
    }
}

/// Project a live Stargate [`SessionFlowGraph`] into Session Flow's [`FleetData`].
pub(crate) fn from_session_flow(
    fleet_id: &str,
    fleet_name: &str,
    graph: SessionFlowGraph,
    now_ms: i64,
) -> FleetData {
    let unique_threads = build_unique_thread_map(&graph.threads);
    let sessions = graph
        .sessions
        .into_iter()
        .map(|node| project_node(node, &unique_threads, None, now_ms))
        .collect();
    let conversations = graph
        .threads
        .into_iter()
        .map(|thread| project_thread(thread, now_ms))
        .collect();
    let display_name = if graph.fleet_name.is_empty() {
        fleet_name.to_owned()
    } else {
        graph.fleet_name
    };
    FleetData::new(
        FleetSource::LiveFleet {
            fleet_id: fleet_id.to_owned(),
        },
        display_name,
        "Stargate Session Flow".to_owned(),
        sessions,
        conversations,
    )
}

/// Actionable banner for non-ready or degraded [`FleetState`] values.
pub(crate) fn fleet_state_banner(state: &FleetState) -> Option<(String, String)> {
    match state {
        FleetState::Ready | FleetState::Followed(Link::Live | Link::Polling) => None,
        FleetState::Checking | FleetState::Followed(Link::Connecting | Link::Reconnecting) => {
            Some((
                state.label().to_owned(),
                "Connecting to Stargate Fleet API…".to_owned(),
            ))
        }
        FleetState::NotConfigured
        | FleetState::InvalidAddress
        | FleetState::NoToken
        | FleetState::ManagedUnavailable
        | FleetState::AddressChanged { .. }
        | FleetState::StoreUnavailable
        | FleetState::ClearFailed
        | FleetState::Followed(Link::TokenRefused | Link::Forbidden | Link::Unreachable) => {
            let detail = state
                .help()
                .unwrap_or("Check fleet connection and credentials in Settings.")
                .to_owned();
            Some((state.label().to_owned(), detail))
        }
    }
}

/// Compact navigator badge text for a configured live fleet.
pub(crate) fn fleet_badge(state: &FleetState) -> &'static str {
    match state {
        FleetState::Followed(Link::Live) => "live",
        FleetState::Followed(Link::Polling) => "poll",
        FleetState::Ready => "ready",
        FleetState::Checking | FleetState::Followed(Link::Connecting | Link::Reconnecting) => {
            "sync"
        }
        FleetState::NoToken => "token",
        FleetState::ManagedUnavailable
        | FleetState::Followed(Link::TokenRefused | Link::Forbidden) => "auth",
        FleetState::AddressChanged { .. }
        | FleetState::StoreUnavailable
        | FleetState::ClearFailed
        | FleetState::NotConfigured
        | FleetState::InvalidAddress
        | FleetState::Followed(Link::Unreachable) => "offline",
    }
}

fn build_unique_thread_map(threads: &[SessionFlowThread]) -> HashMap<String, Option<String>> {
    let mut map: HashMap<String, Option<String>> = HashMap::new();
    for thread in threads {
        for participant in &thread.participant_ids {
            map.entry(participant.clone())
                .and_modify(|existing| {
                    if existing.as_deref() != Some(thread.id.as_str()) {
                        *existing = None;
                    }
                })
                .or_insert_with(|| Some(thread.id.clone()));
        }
    }
    map
}

fn resolve_source_label(backend: &str, stream_supported: bool) -> String {
    if backend.is_empty() {
        "Stargate Session Flow".to_owned()
    } else if stream_supported {
        format!("{backend} · Stargate SSE")
    } else {
        format!("{backend} · Stargate")
    }
}

fn resolve_agent_name(name: String, member: Option<&str>, agent_id: &str) -> String {
    if !name.is_empty() {
        return name;
    }
    member
        .filter(|value| !value.is_empty())
        .unwrap_or(agent_id)
        .to_owned()
}

fn project_node(
    node: SessionFlowNode,
    unique_threads: &HashMap<String, Option<String>>,
    inherited_member: Option<&str>,
    now_ms: i64,
) -> Arc<SessionRecord> {
    let role = map_flow_role(node.role, node.depth);
    let status = map_flow_status(node.status);
    let age_minutes = age_minutes_from_ms(node.updated_at.or(node.created_at), now_ms);
    let thread_id = unique_threads.get(&node.id).and_then(|entry| entry.clone());
    let session_id = node
        .session_id
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| node.id.clone());
    let member = node
        .member
        .filter(|value| !value.is_empty())
        .or_else(|| inherited_member.map(str::to_owned));
    let agent_name = resolve_agent_name(node.name, member.as_deref(), &node.agent_id);
    let model = node
        .model
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "configured".to_owned());
    let source = resolve_source_label(&node.backend, node.stream_supported);
    let summary = if node.summary.is_empty() {
        status.label().to_owned()
    } else {
        node.summary
    };
    let agent_id = (!node.agent_id.is_empty()).then_some(node.agent_id);
    let subagents = node
        .children
        .into_iter()
        .map(|child| project_node(child, unique_threads, member.as_deref(), now_ms))
        .collect();

    Arc::new(SessionRecord {
        id: node.id,
        session_id,
        agent_id,
        member,
        agent_name,
        ship_name: node.ship_name,
        role,
        parent_id: node.parent_id,
        thread_id,
        backend: node.backend,
        model,
        source,
        status,
        summary,
        age_minutes,
        diffs_supported: node.diffs_supported,
        stream_supported: node.stream_supported,
        turns: Vec::new(),
        subagents,
    })
}

fn project_thread(thread: SessionFlowThread, now_ms: i64) -> ConversationThread {
    let transport = map_flow_transport(thread.transport);
    let age_minutes = age_minutes_from_ms(thread.updated_at.or(thread.created_at), now_ms);
    let key = format!("{} {}", transport.label(), thread.channel);
    let title = if thread.title.is_empty() {
        key.clone()
    } else {
        thread.title
    };
    let thread_ref = ThreadRef::new(transport, &thread.channel, &thread.root_id);
    // Mini-node edges are emitted horizontally from `SessionRecord.subagents`.
    let edges = thread
        .edges
        .into_iter()
        .filter(|edge| !is_mini_edge(edge.kind))
        .map(project_edge)
        .collect();
    ConversationThread {
        id: thread.id,
        key,
        title,
        thread_ref,
        age_minutes,
        status: map_flow_status(thread.status),
        summary: thread.summary,
        participant_ids: thread.participant_ids,
        edges,
    }
}

fn is_mini_edge(kind: SessionFlowEdgeKind) -> bool {
    match kind {
        SessionFlowEdgeKind::Subagent | SessionFlowEdgeKind::Subsession => true,
        SessionFlowEdgeKind::Dispatch
        | SessionFlowEdgeKind::Task
        | SessionFlowEdgeKind::Hierarchy
        | SessionFlowEdgeKind::Unknown => false,
    }
}

fn project_edge(edge: SessionFlowEdge) -> ConversationEdge {
    ConversationEdge {
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.label,
        active: edge.active,
        conversation_id: edge.thread_id,
    }
}

fn map_flow_role(role: SessionFlowRole, depth: u32) -> AgentRole {
    match role {
        SessionFlowRole::RearAdmiral => AgentRole::RearAdmiral,
        SessionFlowRole::Captain => AgentRole::Captain,
        SessionFlowRole::Crew => AgentRole::Crew,
        SessionFlowRole::Subagent => AgentRole::Subagent,
        SessionFlowRole::Subsession => AgentRole::Subsession,
        SessionFlowRole::Unknown => {
            if depth >= SUBSESSION_MIN_DEPTH {
                AgentRole::Subsession
            } else if depth == 1 {
                AgentRole::Subagent
            } else {
                AgentRole::Crew
            }
        }
    }
}

fn map_flow_transport(transport: SessionFlowTransport) -> ThreadTransport {
    match transport {
        SessionFlowTransport::Irc | SessionFlowTransport::Unknown => ThreadTransport::Irc,
        SessionFlowTransport::Slack => ThreadTransport::Slack,
        SessionFlowTransport::Teams => ThreadTransport::Teams,
    }
}
