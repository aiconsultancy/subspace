//! Pure projection of durable Stargate transcripts (`SessionTranscriptPage`)
//! and bounded unified file diffs (`SessionDiff`) into Session Flow's model.

use subspace_client_fleet::session_flow::{
    SessionDiff, SessionDiffFile, SessionDiffStatus, SessionTranscriptItem, SessionTranscriptPage,
    SessionTranscriptTurn,
};

use crate::live::{age_minutes_from_ms, map_flow_status};
use crate::model::format_age;
use crate::records::{SessionRecord, TranscriptItem, TranscriptTurn, latest_preview};

const DIFF_TURN_ID: &str = "session-diff-summary";
const MAX_SUMMARY_CHARS: usize = 96;

/// Merge a durable `SessionTranscriptPage` into `session`, preserving any live
/// turns that have not yet settled if their IDs are absent from the page.
pub(crate) fn merge_transcript(
    session: &mut SessionRecord,
    page: &SessionTranscriptPage,
    now_ms: i64,
) {
    let mut turns: Vec<TranscriptTurn> = page
        .turns
        .iter()
        .map(|turn| project_durable_turn(turn, now_ms))
        .collect();
    if turns.is_empty() && !session.turns.is_empty() {
        return;
    }
    for existing in &session.turns {
        if existing.status.is_live() && !turns.iter().any(|turn| turn.id == existing.id) {
            turns.push(existing.clone());
        }
    }
    session.turns = turns;
    session.diffs_supported = session.diffs_supported || page.diffs_supported;
    if let Some(preview) = latest_preview(session) {
        session.summary = truncate_summary(preview);
    }
}

/// Merge bounded per-session unified file diffs into `session` idempotently.
pub(crate) fn merge_diffs(session: &mut SessionRecord, diff: &SessionDiff) {
    if !diff.supported {
        return;
    }
    for turn in &mut session.turns {
        turn.items.retain(|item| !is_file_edit(item));
    }
    session.turns.retain(|turn| turn.id != DIFF_TURN_ID);
    if diff.files.is_empty() {
        return;
    }
    let edits: Vec<TranscriptItem> = diff.files.iter().map(project_diff_file).collect();
    if let Some(last) = session.turns.last_mut() {
        last.items.extend(edits);
    } else {
        session.turns.push(TranscriptTurn {
            id: DIFF_TURN_ID.to_owned(),
            started_label: "session diff".to_owned(),
            status: session.status,
            tokens_in: 0,
            tokens_out: 0,
            thread_id: session.thread_id.clone(),
            items: edits,
        });
    }
}

pub(crate) fn is_file_edit(item: &TranscriptItem) -> bool {
    match item {
        TranscriptItem::FileEdit { .. } => true,
        TranscriptItem::Prompt { .. }
        | TranscriptItem::Reasoning { .. }
        | TranscriptItem::ToolCall { .. }
        | TranscriptItem::Reply { .. } => false,
    }
}

pub(crate) fn truncate_summary(text: &str) -> String {
    let first_line = text.lines().next().unwrap_or_default().trim();
    if first_line.chars().count() <= MAX_SUMMARY_CHARS {
        return first_line.to_owned();
    }
    let mut clipped: String = first_line.chars().take(MAX_SUMMARY_CHARS - 1).collect();
    clipped.push('…');
    clipped
}

fn project_durable_turn(turn: &SessionTranscriptTurn, now_ms: i64) -> TranscriptTurn {
    let started_label = match turn.created_at {
        Some(ts) => format_age(age_minutes_from_ms(Some(ts), now_ms)),
        None => "recorded".to_owned(),
    };
    let items = turn.items.iter().filter_map(project_durable_item).collect();
    TranscriptTurn {
        id: turn.id.clone(),
        started_label,
        status: map_flow_status(turn.status),
        tokens_in: 0,
        tokens_out: 0,
        thread_id: turn.thread_id.clone(),
        items,
    }
}

fn project_durable_item(item: &SessionTranscriptItem) -> Option<TranscriptItem> {
    match item {
        SessionTranscriptItem::Prompt { author, text, .. } => Some(TranscriptItem::Prompt {
            author: if author.is_empty() {
                "user".to_owned()
            } else {
                author.clone()
            },
            text: text.clone(),
        }),
        SessionTranscriptItem::Reasoning { text, .. } => {
            Some(TranscriptItem::Reasoning { text: text.clone() })
        }
        SessionTranscriptItem::Tool {
            name,
            summary,
            status,
            input,
            output,
            ..
        } => Some(TranscriptItem::ToolCall {
            name: if name.is_empty() {
                "tool".to_owned()
            } else {
                name.clone()
            },
            summary: summary.clone(),
            status: map_flow_status(*status),
            input: input.clone(),
            output: output.clone(),
        }),
        SessionTranscriptItem::Notice { label } => Some(TranscriptItem::Reasoning {
            text: label.clone(),
        }),
        SessionTranscriptItem::Reply { text, .. } => {
            Some(TranscriptItem::Reply { text: text.clone() })
        }
        SessionTranscriptItem::Unknown | _ => None,
    }
}

fn project_diff_file(file: &SessionDiffFile) -> TranscriptItem {
    let summary = if !file.summary.is_empty() {
        file.summary.clone()
    } else {
        match file.status {
            SessionDiffStatus::Added => "Added file".to_owned(),
            SessionDiffStatus::Deleted => "Deleted file".to_owned(),
            SessionDiffStatus::Modified | SessionDiffStatus::Unknown => "Modified file".to_owned(),
        }
    };
    TranscriptItem::FileEdit {
        path: file.path.clone(),
        summary,
        additions: file.additions,
        deletions: file.deletions,
        diff: file.patch.clone(),
    }
}
