//! Operator-only Stargate Session Flow wire types (`GET /api/v1/session-flow`,
//! `/sessions/{sessionId}/transcript`, and `/sessions/{sessionId}/diff`).
//!
//! Content-bearing structs deliberately omit `Debug` so prompts, reasoning,
//! tool inputs/outputs, and unified file diffs never leak into logs or panics.

use serde::Deserialize;

mod read;

/// Conversation age window accepted by `GET /api/v1/session-flow?age=...`.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionFlowAge {
    #[serde(rename = "1h")]
    OneHour,
    #[serde(rename = "6h")]
    SixHours,
    #[default]
    #[serde(rename = "24h")]
    TwentyFourHours,
    #[serde(rename = "7d")]
    SevenDays,
    #[serde(rename = "all")]
    All,
    #[serde(other)]
    Unknown,
}

impl SessionFlowAge {
    pub fn query_value(self) -> &'static str {
        match self {
            Self::OneHour => "1h",
            Self::SixHours => "6h",
            Self::TwentyFourHours | Self::Unknown => "24h",
            Self::SevenDays => "7d",
            Self::All => "all",
        }
    }
}

/// Agent or child session role in a Session Flow tree.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionFlowRole {
    RearAdmiral,
    Captain,
    Crew,
    Subagent,
    Subsession,
    #[default]
    #[serde(other)]
    Unknown,
}

/// Execution status reported for a Session Flow node, turn, or thread.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionFlowStatus {
    Streaming,
    Active,
    Queued,
    Completed,
    #[default]
    Idle,
    Failed,
    #[serde(other)]
    Unknown,
}

/// Messaging transport that originated a correlated thread.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionFlowTransport {
    Irc,
    Slack,
    Teams,
    #[default]
    #[serde(other)]
    Unknown,
}

/// Directed edge category inside a correlated conversation thread.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionFlowEdgeKind {
    Dispatch,
    Task,
    Subagent,
    Subsession,
    #[default]
    Hierarchy,
    #[serde(other)]
    Unknown,
}

/// One node in the fleet hierarchy (officer, crew, sub-agent, or nested sub-session).
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionFlowNode {
    pub id: String,
    pub session_id: Option<String>,
    pub agent_id: String,
    pub member: Option<String>,
    pub name: String,
    pub ship_name: Option<String>,
    pub role: SessionFlowRole,
    pub parent_id: Option<String>,
    pub parent_session_id: Option<String>,
    pub depth: u32,
    pub backend: String,
    pub model: Option<String>,
    pub status: SessionFlowStatus,
    pub summary: String,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub diffs_supported: bool,
    pub stream_supported: bool,
    pub children: Vec<SessionFlowNode>,
}

/// One directed hand-off edge inside a correlated conversation thread.
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionFlowEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub label: String,
    pub active: bool,
    pub thread_id: String,
    pub kind: SessionFlowEdgeKind,
}

/// One canonical thread spanning long-running agent sessions.
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionFlowThread {
    pub id: String,
    pub transport: SessionFlowTransport,
    pub channel: String,
    pub root_id: String,
    pub title: String,
    pub status: SessionFlowStatus,
    pub summary: String,
    pub created_at: Option<i64>,
    pub updated_at: Option<i64>,
    pub participant_ids: Vec<String>,
    pub edges: Vec<SessionFlowEdge>,
}

/// `V1SessionFlow`: fleet graph and correlated threads for an age window.
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionFlowGraph {
    pub api_version: u32,
    pub generated_at: i64,
    pub fleet_name: String,
    pub age: SessionFlowAge,
    pub sessions: Vec<SessionFlowNode>,
    pub threads: Vec<SessionFlowThread>,
}

/// Detail query parameter accepted by the Stargate transcript route.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TranscriptDetailParam {
    Summary,
    #[default]
    Full,
    #[serde(other)]
    Unknown,
}

impl TranscriptDetailParam {
    pub fn query_value(self) -> &'static str {
        match self {
            Self::Summary => "summary",
            Self::Full | Self::Unknown => "full",
        }
    }
}

/// One structured item inside a durable transcript turn (no `Debug`).
#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[non_exhaustive]
pub enum SessionTranscriptItem {
    #[serde(rename_all = "camelCase")]
    Prompt {
        #[serde(default)]
        author: String,
        #[serde(default)]
        text: String,
        #[serde(default)]
        truncated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Reasoning {
        #[serde(default)]
        text: String,
        #[serde(default)]
        truncated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Tool {
        #[serde(default)]
        name: String,
        #[serde(default)]
        summary: String,
        #[serde(default)]
        status: SessionFlowStatus,
        #[serde(default)]
        input: String,
        #[serde(default)]
        output: String,
        #[serde(default)]
        child_session_id: Option<String>,
        #[serde(default)]
        truncated: bool,
    },
    #[serde(rename_all = "camelCase")]
    Notice {
        #[serde(default)]
        label: String,
    },
    #[serde(rename_all = "camelCase")]
    Reply {
        #[serde(default)]
        text: String,
        #[serde(default)]
        truncated: bool,
    },
    #[serde(other)]
    Unknown,
}

/// One grouped execution turn in a durable session transcript (no `Debug`).
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionTranscriptTurn {
    pub id: String,
    pub created_at: Option<i64>,
    pub model: Option<String>,
    pub status: SessionFlowStatus,
    pub thread_id: Option<String>,
    pub items: Vec<SessionTranscriptItem>,
    pub omitted_parts: Option<u32>,
}

/// `V1SessionTranscript`: one page of a session's durable transcript (no `Debug`).
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionTranscriptPage {
    pub api_version: u32,
    pub session_id: String,
    pub agent_id: String,
    pub member: Option<String>,
    pub backend: String,
    pub detail: TranscriptDetailParam,
    pub diffs_supported: bool,
    pub turns: Vec<SessionTranscriptTurn>,
    pub next_cursor: Option<String>,
}

/// File change status returned by OpenCode V2 `session.diff`.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SessionDiffStatus {
    Added,
    #[default]
    Modified,
    Deleted,
    #[serde(other)]
    Unknown,
}

/// One changed file in a session diff (no `Debug`).
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionDiffFile {
    pub path: String,
    pub status: SessionDiffStatus,
    pub summary: String,
    pub additions: usize,
    pub deletions: usize,
    pub patch: String,
    pub truncated: bool,
}

/// `V1SessionDiff`: bounded per-session unified file diffs (no `Debug`).
#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct SessionDiff {
    pub api_version: u32,
    pub session_id: String,
    pub agent_id: String,
    pub supported: bool,
    pub total_files: usize,
    pub additions: usize,
    pub deletions: usize,
    pub truncated: bool,
    pub files: Vec<SessionDiffFile>,
}

/// Options for fetching one durable transcript page.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TranscriptQuery<'a> {
    pub cursor: Option<&'a str>,
    pub limit: Option<u16>,
    pub detail: TranscriptDetailParam,
}
