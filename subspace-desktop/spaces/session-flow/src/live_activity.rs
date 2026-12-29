//! Pure projection of live SSE `AgentActivity` turns into matching Session
//! Flow nodes (officer root, depth-1 sub-agents, and depth-2+ nested
//! sub-sessions matched via `TurnSession.id`).

use subspace_client_fleet::activity::{
    ActivityContent, ActivityEntry, ActivityItem, ActivityTurn, AgentActivity, ToolItem, TurnStatus,
};

use crate::live::age_minutes_from_ms;
use crate::live_transcript::{is_file_edit, truncate_summary};
use crate::model::{SessionStatus, format_age};
use crate::records::{FleetData, TranscriptItem, TranscriptTurn, latest_preview};

/// Merge live SSE `AgentActivity` turns into matching nodes of `fleet`.
/// Returns `true` if any node updated.
pub(crate) fn merge_live_activity(
    fleet: &mut FleetData,
    activity: &AgentActivity,
    now_ms: i64,
) -> bool {
    let mut changed = false;
    for turn in &activity.turns {
        let native_session_id = turn
            .summary
            .session
            .as_ref()
            .and_then(|session| session.id.as_deref())
            .filter(|id| !id.is_empty());
        let target = match native_session_id {
            Some(session_id) => fleet.find_by_session_id_mut(session_id),
            None => match activity.agent.member.as_deref() {
                Some(member) => fleet.find_crew_root_mut(&activity.agent.id, member),
                None => fleet.find_agent_root_mut(&activity.agent.id),
            },
        };
        let Some(record) = target else {
            continue;
        };
        let projected = project_activity_turn(turn, now_ms);
        let status = projected.status;
        if upsert_turn(&mut record.turns, projected) {
            changed = true;
        }
        if (status.is_live() || record.status.is_live()) && record.status != status {
            record.status = status;
            changed = true;
        }
        if let Some(preview) = latest_preview(record) {
            let next_summary = truncate_summary(preview);
            if record.summary != next_summary {
                record.summary = next_summary;
                changed = true;
            }
        }
    }
    changed
}

fn project_activity_turn(turn: &ActivityTurn, now_ms: i64) -> TranscriptTurn {
    let (tokens_in, tokens_out) = match &turn.summary.usage {
        Some(usage) => (usage.tokens.input, usage.tokens.output),
        None => (0, 0),
    };
    let items = turn
        .items
        .iter()
        .filter_map(project_activity_entry)
        .collect();
    TranscriptTurn {
        id: turn.summary.id.clone(),
        started_label: format_age(age_minutes_from_ms(Some(turn.summary.started_at), now_ms)),
        status: map_turn_status(turn.summary.status),
        tokens_in,
        tokens_out,
        thread_id: None,
        items,
    }
}

fn project_activity_entry(entry: &ActivityEntry) -> Option<TranscriptItem> {
    match entry {
        ActivityEntry::Item(item) => project_activity_item(item),
        ActivityEntry::Paged(paged) => Some(TranscriptItem::ToolCall {
            name: paged.name.clone().unwrap_or_else(|| paged.kind.clone()),
            summary: format!("Large {} item ({} bytes)", paged.kind, paged.paged.bytes),
            status: map_item_status(&paged.status),
            input: String::new(),
            output: String::new(),
        }),
        ActivityEntry::Unknown(_) => None,
    }
}

fn project_activity_item(item: &ActivityItem) -> Option<TranscriptItem> {
    match item {
        ActivityItem::Text(text) => Some(TranscriptItem::Reply {
            text: text.text.clone(),
        }),
        ActivityItem::Reasoning(text) => Some(TranscriptItem::Reasoning {
            text: text.text.clone(),
        }),
        ActivityItem::Tool(tool) => Some(project_tool_item(tool)),
        ActivityItem::Step(_) => None,
    }
}

fn project_tool_item(tool: &ToolItem) -> TranscriptItem {
    let name = tool.name.clone().unwrap_or_else(|| "tool".to_owned());
    let input = match &tool.input {
        Some(value) => value.to_string(),
        None => tool.raw_input.clone(),
    };
    let output = format_tool_output(tool);
    let summary = format!("{name} · {}", tool.status);
    TranscriptItem::ToolCall {
        name,
        summary,
        status: map_item_status(&tool.status),
        input,
        output,
    }
}

fn format_tool_output(tool: &ToolItem) -> String {
    if let Some(error) = &tool.error {
        return error.message.clone();
    }
    let Some(parts) = &tool.content else {
        return String::new();
    };
    parts
        .iter()
        .filter_map(|part| match part {
            ActivityContent::Text { text, .. } => Some(text.as_str()),
            ActivityContent::File { name, mime, .. } => name.as_deref().or(Some(mime.as_str())),
            ActivityContent::Other(_) => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn map_turn_status(status: TurnStatus) -> SessionStatus {
    match status {
        TurnStatus::Running => SessionStatus::Streaming,
        TurnStatus::Completed => SessionStatus::Completed,
        TurnStatus::Failed | TurnStatus::Cancelled => SessionStatus::Failed,
        TurnStatus::Unknown => SessionStatus::Idle,
    }
}

fn map_item_status(status: &str) -> SessionStatus {
    match status {
        "running" | "input" | "streaming" => SessionStatus::Streaming,
        "completed" => SessionStatus::Completed,
        "failed" | "error" => SessionStatus::Failed,
        _ => SessionStatus::Active,
    }
}

fn upsert_turn(turns: &mut Vec<TranscriptTurn>, mut incoming: TranscriptTurn) -> bool {
    if let Some(slot) = turns.iter_mut().find(|turn| turn.id == incoming.id) {
        if incoming.thread_id.is_none() {
            incoming.thread_id = slot.thread_id.clone();
        }
        let mut preserved_edits: Vec<TranscriptItem> = slot
            .items
            .iter()
            .filter(|item| is_file_edit(item))
            .cloned()
            .collect();
        incoming.items.append(&mut preserved_edits);
        if *slot == incoming {
            return false;
        }
        *slot = incoming;
        true
    } else {
        turns.push(incoming);
        true
    }
}
