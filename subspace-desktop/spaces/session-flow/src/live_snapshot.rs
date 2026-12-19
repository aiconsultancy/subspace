//! Fallback adapter projecting a live `subspace_client_fleet::FleetSnapshot`
//! into Session Flow's domain model when a connected Stargate gateway does not
//! enable `api.sessionFlow`.

use std::sync::Arc;

use subspace_client_fleet::FleetSnapshot;
use subspace_client_fleet::model::{Activity, CrewMember, FleetOverview, Ship, ShipDetail};

use crate::model::{AgentRole, FleetSource, SessionStatus};
use crate::records::{
    ConversationEdge, ConversationThread, FleetData, SessionRecord, TranscriptItem, TranscriptTurn,
};
use crate::source_thread::{ThreadRef, ThreadTransport};

const LIVE_AGE_MINUTES: u32 = 1;
const LIVE_SOURCE: &str = "Stargate Fleet API (topology)";
const LIVE_CONVERSATION_ID: &str = "live-topology";

fn map_activity(activity: Activity) -> SessionStatus {
    match activity {
        Activity::Running => SessionStatus::Streaming,
        Activity::Uncertain => SessionStatus::Active,
        Activity::Queued => SessionStatus::Queued,
        Activity::Idle => SessionStatus::Idle,
        Activity::Unprovisioned | Activity::Unknown => SessionStatus::Completed,
    }
}

/// Build a fallback `FleetData` projection from a live Stargate `FleetSnapshot`.
pub(crate) fn from_fleet_snapshot(
    fleet_id: &str,
    fleet_name: &str,
    snapshot: Option<&FleetSnapshot>,
    note: &str,
) -> FleetData {
    let Some(snapshot) = snapshot else {
        return empty_live_fleet(fleet_id, fleet_name, note);
    };
    let Some(overview) = snapshot.overview.as_ref() else {
        return empty_live_fleet(fleet_id, fleet_name, note);
    };

    let mut sessions = Vec::new();
    let mut participants = Vec::new();
    let mut edges = Vec::new();

    let admiral_id = admiral_session(overview).map(|record| {
        let id = record.id.clone();
        sessions.push(record);
        participants.push(id.clone());
        id
    });

    for ship in &overview.ships {
        append_ship(
            ship,
            snapshot.ships.get(&ship.id),
            admiral_id.as_deref(),
            &mut LiveBuilder {
                sessions: &mut sessions,
                participants: &mut participants,
                edges: &mut edges,
            },
        );
    }

    let conversations = live_conversations(&overview.name, &sessions, participants, edges);
    FleetData::new(
        FleetSource::LiveFleet {
            fleet_id: fleet_id.to_owned(),
        },
        fleet_name.to_owned(),
        note.to_owned(),
        sessions,
        conversations,
    )
}

pub(crate) fn empty_live_fleet(fleet_id: &str, fleet_name: &str, note: &str) -> FleetData {
    FleetData::new(
        FleetSource::LiveFleet {
            fleet_id: fleet_id.to_owned(),
        },
        fleet_name.to_owned(),
        note.to_owned(),
        Vec::new(),
        Vec::new(),
    )
}

struct LiveBuilder<'a> {
    sessions: &'a mut Vec<Arc<SessionRecord>>,
    participants: &'a mut Vec<String>,
    edges: &'a mut Vec<ConversationEdge>,
}

fn admiral_session(overview: &FleetOverview) -> Option<Arc<SessionRecord>> {
    let admiral = overview.admiral.as_ref()?;
    let status = map_activity(admiral.activity);
    Some(Arc::new(SessionRecord {
        id: format!("live-admiral-{}", admiral.id),
        session_id: admiral.id.clone(),
        agent_id: Some(admiral.id.clone()),
        member: None,
        agent_name: admiral.name.clone(),
        ship_name: Some(overview.name.clone()),
        role: AgentRole::RearAdmiral,
        parent_id: None,
        thread_id: None,
        backend: admiral.backend.clone(),
        model: admiral
            .model
            .clone()
            .unwrap_or_else(|| "configured".to_owned()),
        source: LIVE_SOURCE.to_owned(),
        status,
        summary: format!("{} · {}", admiral.transport, status.label()),
        age_minutes: LIVE_AGE_MINUTES,
        diffs_supported: false,
        stream_supported: false,
        turns: fallback_turn(&admiral.name, "Rear Admiral live overview"),
        subagents: Vec::new(),
    }))
}

fn append_ship(
    ship: &Ship,
    detail: Option<&ShipDetail>,
    admiral_id: Option<&str>,
    out: &mut LiveBuilder<'_>,
) {
    let cap_id = format!("live-captain-{}", ship.id);
    let cap_status = if ship.available {
        map_activity(ship.captain.activity)
    } else {
        SessionStatus::Failed
    };
    let summary = ship
        .repository
        .clone()
        .unwrap_or_else(|| format!("{} · {}", ship.captain.transport, cap_status.label()));

    out.sessions.push(Arc::new(SessionRecord {
        id: cap_id.clone(),
        session_id: ship.captain.id.clone(),
        agent_id: Some(ship.captain.id.clone()),
        member: None,
        agent_name: ship.captain.name.clone(),
        ship_name: Some(ship.name.clone()),
        role: AgentRole::Captain,
        parent_id: admiral_id.map(str::to_owned),
        thread_id: None,
        backend: ship.captain.backend.clone(),
        model: ship
            .captain
            .model
            .clone()
            .unwrap_or_else(|| "configured".to_owned()),
        source: LIVE_SOURCE.to_owned(),
        status: cap_status,
        summary,
        age_minutes: LIVE_AGE_MINUTES,
        diffs_supported: false,
        stream_supported: false,
        turns: fallback_turn(&ship.captain.name, "Live captain status"),
        subagents: Vec::new(),
    }));
    out.participants.push(cap_id.clone());

    if let Some(admiral) = admiral_id {
        out.edges.push(ConversationEdge {
            id: format!("live-edge-{admiral}-{cap_id}"),
            source: admiral.to_owned(),
            target: cap_id.clone(),
            label: ship.name.clone(),
            active: cap_status.is_live(),
            conversation_id: LIVE_CONVERSATION_ID.to_owned(),
        });
    }
    if let Some(detail) = detail {
        append_live_crew(detail, &cap_id, out);
    }
}

fn append_live_crew(detail: &ShipDetail, cap_id: &str, out: &mut LiveBuilder<'_>) {
    for member in &detail.crew_members {
        let crew_id = format!("live-crew-{}-{}", detail.ship.id, member.id);
        let status = map_activity(member.activity);
        let task_summary = member
            .current_task()
            .map(|task| task.summary.clone())
            .filter(|summary| !summary.is_empty())
            .unwrap_or_else(|| status.label().to_owned());
        let subagents = live_subagents(member, &detail.ship.name, &crew_id);

        out.sessions.push(Arc::new(SessionRecord {
            id: crew_id.clone(),
            session_id: member.id.clone(),
            agent_id: Some(detail.ship.captain.id.clone()),
            member: Some(member.id.clone()),
            agent_name: member.name.clone(),
            ship_name: Some(detail.ship.name.clone()),
            role: AgentRole::Crew,
            parent_id: Some(cap_id.to_owned()),
            thread_id: Some(LIVE_CONVERSATION_ID.to_owned()),
            backend: member.backend.clone(),
            model: member
                .model
                .clone()
                .unwrap_or_else(|| "configured".to_owned()),
            source: LIVE_SOURCE.to_owned(),
            status,
            summary: task_summary.clone(),
            age_minutes: LIVE_AGE_MINUTES,
            diffs_supported: false,
            stream_supported: false,
            turns: fallback_turn(&member.name, &task_summary),
            subagents,
        }));
        out.participants.push(crew_id.clone());
        out.edges.push(ConversationEdge {
            id: format!("live-edge-{cap_id}-{crew_id}"),
            source: cap_id.to_owned(),
            target: crew_id,
            label: "crew".to_owned(),
            active: status.is_live(),
            conversation_id: LIVE_CONVERSATION_ID.to_owned(),
        });
    }
}

fn live_subagents(
    member: &CrewMember,
    ship_name: &str,
    parent_id: &str,
) -> Vec<Arc<SessionRecord>> {
    member
        .subagents
        .iter()
        .map(|sub| {
            Arc::new(SessionRecord {
                id: format!("live-sub-{parent_id}-{}", sub.id),
                session_id: sub.id.clone(),
                agent_id: None,
                member: Some(member.id.clone()),
                agent_name: if sub.title.is_empty() {
                    sub.id.clone()
                } else {
                    sub.title.clone()
                },
                ship_name: Some(ship_name.to_owned()),
                role: AgentRole::Subagent,
                parent_id: Some(parent_id.to_owned()),
                thread_id: Some(LIVE_CONVERSATION_ID.to_owned()),
                backend: member.backend.clone(),
                model: member
                    .model
                    .clone()
                    .unwrap_or_else(|| "inherited".to_owned()),
                source: LIVE_SOURCE.to_owned(),
                status: SessionStatus::Active,
                summary: "Child sub-agent session reported by Stargate".to_owned(),
                age_minutes: LIVE_AGE_MINUTES,
                diffs_supported: false,
                stream_supported: false,
                turns: fallback_turn(
                    &sub.title,
                    "Enable api.sessionFlow on Stargate for full child transcripts",
                ),
                subagents: Vec::new(),
            })
        })
        .collect()
}

fn live_conversations(
    overview_name: &str,
    sessions: &[Arc<SessionRecord>],
    participants: Vec<String>,
    edges: Vec<ConversationEdge>,
) -> Vec<ConversationThread> {
    if participants.is_empty() {
        return Vec::new();
    }
    let status = if sessions
        .iter()
        .any(|session| session.status == SessionStatus::Streaming)
    {
        SessionStatus::Streaming
    } else {
        SessionStatus::Active
    };
    vec![ConversationThread {
        id: LIVE_CONVERSATION_ID.to_owned(),
        key: "TOPOLOGY".to_owned(),
        title: format!("{overview_name} · live topology"),
        thread_ref: ThreadRef::new(ThreadTransport::Irc, "#fleet", LIVE_CONVERSATION_ID),
        age_minutes: LIVE_AGE_MINUTES,
        status,
        summary: "Live topology from Stargate Fleet API. Enable api.sessionFlow on the gateway to inspect durable transcripts, diffs, and correlated threads.".to_owned(),
        participant_ids: participants,
        edges,
    }]
}

fn fallback_turn(name: &str, summary: &str) -> Vec<TranscriptTurn> {
    vec![TranscriptTurn {
        id: format!("live-topology-{name}"),
        started_label: "live".to_owned(),
        status: SessionStatus::Active,
        tokens_in: 0,
        tokens_out: 0,
        thread_id: Some(LIVE_CONVERSATION_ID.to_owned()),
        items: vec![TranscriptItem::Reply {
            text: format!(
                "{summary}. Enable api.sessionFlow on Stargate to load durable transcripts and file diffs."
            ),
        }],
    }]
}
