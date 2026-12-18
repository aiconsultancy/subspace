//! Fictional Aurora Fleet dataset assembly, live stream tick producer, and
//! template materialiser for demo session records (with recursive sub-agents and sub-sessions).

use crate::model::{AgentRole, FleetSource, SessionStatus};
use crate::records::{FleetData, SessionRecord, TranscriptItem, TranscriptTurn};
use crate::{demo_conversations, demo_crew_api, demo_crew_desktop, demo_officers};

pub(crate) enum ItemTemplate {
    Prompt {
        author: &'static str,
        text: &'static str,
    },
    Reasoning(&'static str),
    Tool {
        name: &'static str,
        summary: &'static str,
        input: &'static str,
        output: &'static str,
    },
    FileEdit {
        path: &'static str,
        summary: &'static str,
        additions: usize,
        deletions: usize,
        diff: &'static str,
    },
    Reply(&'static str),
}

pub(crate) struct TurnTemplate {
    pub id: &'static str,
    pub started_label: &'static str,
    pub status: SessionStatus,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub thread_id: Option<&'static str>,
    pub items: &'static [ItemTemplate],
}

pub(crate) struct SessionTemplate {
    pub id: &'static str,
    pub session_id: &'static str,
    pub agent_name: &'static str,
    pub ship_name: &'static str,
    pub role: AgentRole,
    pub parent_id: Option<&'static str>,
    pub thread_id: Option<&'static str>,
    pub model: &'static str,
    pub source: &'static str,
    pub status: SessionStatus,
    pub summary: &'static str,
    pub age_minutes: u32,
    pub turns: &'static [TurnTemplate],
    pub subagents: &'static [SessionTemplate],
}

struct StreamStepSpec {
    session_id: &'static str,
    item: ItemTemplate,
    delta_tokens: u64,
    summary: &'static str,
}

const STREAM_STEPS: &[StreamStepSpec] = &[
    StreamStepSpec {
        session_id: "sub-wren-sqlite",
        item: ItemTemplate::Tool {
            name: "sqlite_query",
            summary: "Scanned 8 child sessions across 148 message parts",
            input: "SELECT id, parent_id, title FROM session WHERE parent_id IS NOT NULL ORDER BY time_updated DESC LIMIT 20;",
            output: "Returned 8 child sessions (7 sub-agents + 1 nested sub-session, 148 parts scanned in 3.2 ms).",
        },
        delta_tokens: 320,
        summary: "Queried sub-agents & sub-sessions from opencode.db",
    },
    StreamStepSpec {
        session_id: "crew-wren",
        item: ItemTemplate::Reasoning(
            "Stargate stamps every pinned turn with s=<irc|slack|teams>;c=...;t=...[;r=...]. Extracting thread roots lets Session Flow slice long-running sessions by thread.",
        ),
        delta_tokens: 245,
        summary: "Extracting IRC/Slack/Teams thread roots from turns",
    },
    StreamStepSpec {
        session_id: "crew-wren",
        item: ItemTemplate::FileEdit {
            path: "stargate/src/transcripts/source-thread.ts",
            summary: "Prefer IRC reply-root tag (r=) over per-message thread id",
            additions: 4,
            deletions: 1,
            diff: "@@ -42,5 +42,8 @@ export function resolveThreadRoot(fields: SourceFields): string {\n   if (fields.transport === \"irc\") {\n-    return fields.threadId;\n+    return fields.replyRoot ?? fields.threadId;\n   }\n+  if (fields.transport === \"teams\") {\n+    return fields.replyRoot ?? fields.threadId;\n+  }\n   return fields.threadId;\n }",
        },
        delta_tokens: 315,
        summary: "Updated thread root resolution for IRC & Teams",
    },
    StreamStepSpec {
        session_id: "crew-wren",
        item: ItemTemplate::Reply(
            "Streaming update: verified read-only SQLite WAL reader + source-line thread extractor against fixture data; zero write locks taken.",
        ),
        delta_tokens: 410,
        summary: "Verified WAL reader & thread root extraction",
    },
    StreamStepSpec {
        session_id: "sub-atlas-security",
        item: ItemTemplate::Tool {
            name: "policy_check",
            summary: "Verified operator auth, no-store headers, and officer socket 404",
            input: "verify_cache_control_no_store(routes=[\"/api/v1/threads\", \"/api/v1/sessions/{id}/transcript\"])",
            output: "PASS: bearer token required, Cache-Control: no-store set, officer Unix sockets return 404.",
        },
        delta_tokens: 280,
        summary: "Confirmed no-store and officer socket isolation",
    },
    StreamStepSpec {
        session_id: "crew-nova",
        item: ItemTemplate::Tool {
            name: "cargo_test",
            summary: "Ran Session Flow crate tests (8 passed, 0 failed)",
            input: "cargo test -p subspace-session-flow-board --locked",
            output: "test result: ok. 8 passed; 0 failed; recursive sub-agent/sub-session mini nodes and thread filters verified.",
        },
        delta_tokens: 390,
        summary: "Mini node & thread filter tests passing",
    },
    StreamStepSpec {
        session_id: "crew-nova",
        item: ItemTemplate::Reply(
            "Streaming update: rendered sub-agents and nested sub-sessions inline as distinct slim mini nodes on the main gpui-flow canvas.",
        ),
        delta_tokens: 355,
        summary: "Rendered inline sub-agent & sub-session nodes",
    },
];

/// Apply one simulated live streaming update to the demo dataset (each step once
/// so active sessions stream realistic events without repeating duplicate lines).
pub(crate) fn apply_stream_tick(data: &mut FleetData, tick: usize) -> Option<String> {
    let spec = STREAM_STEPS.get(tick)?;
    let session = data.find_session_mut(spec.session_id)?;
    session.summary = spec.summary.to_owned();
    if let Some(turn) = session.turns.last_mut() {
        turn.tokens_out += spec.delta_tokens;
        turn.items.push(materialize_item(&spec.item));
    }
    Some(spec.session_id.to_owned())
}

/// Build the fictional Aurora Fleet conversation dataset.
pub(crate) fn aurora_demo_fleet() -> FleetData {
    let sessions = demo_officers::OFFICERS
        .iter()
        .chain(demo_crew_api::API_CREW.iter())
        .chain(demo_crew_desktop::DESKTOP_CREW.iter())
        .map(materialize_session)
        .collect();
    FleetData {
        source: FleetSource::Demo,
        fleet_name: "Aurora Demo Fleet".to_owned(),
        source_note: "Fixture OpenCode SQLite + Stargate stream".to_owned(),
        sessions,
        conversations: demo_conversations::demo_conversations(),
    }
}

fn materialize_session(tpl: &SessionTemplate) -> SessionRecord {
    SessionRecord {
        id: tpl.id.to_owned(),
        session_id: tpl.session_id.to_owned(),
        agent_id: None,
        member: None,
        agent_name: tpl.agent_name.to_owned(),
        ship_name: Some(tpl.ship_name.to_owned()),
        role: tpl.role,
        parent_id: tpl.parent_id.map(str::to_owned),
        thread_id: tpl.thread_id.map(str::to_owned),
        backend: "opencode".to_owned(),
        model: tpl.model.to_owned(),
        source: tpl.source.to_owned(),
        status: tpl.status,
        summary: tpl.summary.to_owned(),
        age_minutes: tpl.age_minutes,
        diffs_supported: false,
        stream_supported: false,
        turns: tpl.turns.iter().map(materialize_turn).collect(),
        subagents: tpl.subagents.iter().map(materialize_session).collect(),
    }
}

fn materialize_turn(tpl: &TurnTemplate) -> TranscriptTurn {
    TranscriptTurn {
        id: tpl.id.to_owned(),
        started_label: tpl.started_label.to_owned(),
        status: tpl.status,
        tokens_in: tpl.tokens_in,
        tokens_out: tpl.tokens_out,
        thread_id: tpl.thread_id.map(str::to_owned),
        items: tpl.items.iter().map(materialize_item).collect(),
    }
}

fn materialize_item(tpl: &ItemTemplate) -> TranscriptItem {
    match tpl {
        ItemTemplate::Prompt { author, text } => TranscriptItem::Prompt {
            author: (*author).to_owned(),
            text: (*text).to_owned(),
        },
        ItemTemplate::Reasoning(text) => TranscriptItem::Reasoning {
            text: (*text).to_owned(),
        },
        ItemTemplate::Tool {
            name,
            summary,
            input,
            output,
        } => TranscriptItem::ToolCall {
            name: (*name).to_owned(),
            summary: (*summary).to_owned(),
            status: SessionStatus::Completed,
            input: (*input).to_owned(),
            output: (*output).to_owned(),
        },
        ItemTemplate::FileEdit {
            path,
            summary,
            additions,
            deletions,
            diff,
        } => TranscriptItem::FileEdit {
            path: (*path).to_owned(),
            summary: (*summary).to_owned(),
            additions: *additions,
            deletions: *deletions,
            diff: (*diff).to_owned(),
        },
        ItemTemplate::Reply(text) => TranscriptItem::Reply {
            text: (*text).to_owned(),
        },
    }
}
