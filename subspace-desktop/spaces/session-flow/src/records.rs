//! Session, transcript, and thread-rooted conversation records for Session Flow.
//! Sub-agent sessions can themselves spawn nested child sub-sessions.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use crate::model::{AgeFilter, AgentRole, FleetSource, SessionStatus};
use crate::source_thread::{ThreadRef, extract_thread_from_prompt};

/// One structured item inside a session turn transcript (no `Debug`: holds content).
#[derive(Clone, PartialEq, Eq)]
pub(crate) enum TranscriptItem {
    Prompt {
        author: String,
        text: String,
    },
    Reasoning {
        text: String,
    },
    ToolCall {
        name: String,
        summary: String,
        status: SessionStatus,
        input: String,
        output: String,
    },
    FileEdit {
        path: String,
        summary: String,
        additions: usize,
        deletions: usize,
        diff: String,
    },
    Reply {
        text: String,
    },
}

/// One execution turn inside a long-running session transcript, optionally
/// tagged with the conversation thread ID it belongs to (no `Debug`: holds content).
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct TranscriptTurn {
    pub id: String,
    pub started_label: String,
    pub status: SessionStatus,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub thread_id: Option<String>,
    pub items: Vec<TranscriptItem>,
}

/// Extract a canonical [`ThreadRef`] from the first prompt item in `turn`, if present.
pub(crate) fn turn_thread_ref(turn: &TranscriptTurn) -> Option<ThreadRef> {
    turn.items.iter().find_map(|item| match item {
        TranscriptItem::Prompt { text, .. } => extract_thread_from_prompt(text),
        TranscriptItem::Reasoning { .. }
        | TranscriptItem::ToolCall { .. }
        | TranscriptItem::FileEdit { .. }
        | TranscriptItem::Reply { .. } => None,
    })
}

/// One agent, sub-agent, or nested sub-session in the hierarchy (no `Debug`: holds content).
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct SessionRecord {
    pub id: String,
    pub session_id: String,
    pub agent_id: Option<String>,
    pub member: Option<String>,
    pub agent_name: String,
    pub ship_name: Option<String>,
    pub role: AgentRole,
    pub parent_id: Option<String>,
    pub thread_id: Option<String>,
    pub backend: String,
    pub model: String,
    pub source: String,
    pub status: SessionStatus,
    pub summary: String,
    pub age_minutes: u32,
    pub diffs_supported: bool,
    pub stream_supported: bool,
    pub turns: Vec<TranscriptTurn>,
    /// Child sub-agent or nested sub-session records (OpenCode supports nested sub-agents).
    pub subagents: Vec<Arc<SessionRecord>>,
}

impl SessionRecord {
    pub(crate) fn total_subagents(&self) -> usize {
        self.subagents
            .iter()
            .map(|child| 1 + child.total_subagents())
            .sum()
    }

    #[cfg(test)]
    pub(crate) fn find_recursive(&self, target_id: &str) -> Option<&Self> {
        if self.id == target_id {
            return Some(self);
        }
        self.subagents
            .iter()
            .find_map(|child| child.find_recursive(target_id))
    }

    pub(crate) fn find_recursive_mut(&mut self, target_id: &str) -> Option<&mut Self> {
        if self.id == target_id {
            return Some(self);
        }
        self.subagents
            .iter_mut()
            .find_map(|child| Arc::make_mut(child).find_recursive_mut(target_id))
    }

    pub(crate) fn find_by_session_id_mut(&mut self, session_id: &str) -> Option<&mut Self> {
        if self.session_id == session_id {
            return Some(self);
        }
        self.subagents
            .iter_mut()
            .find_map(|child| Arc::make_mut(child).find_by_session_id_mut(session_id))
    }
}

/// Return the latest text or tool name from a session's transcript.
pub(crate) fn latest_preview(session: &SessionRecord) -> Option<&str> {
    let turn = session.turns.last()?;
    let item = turn.items.last()?;
    Some(match item {
        TranscriptItem::Reply { text }
        | TranscriptItem::Prompt { text, .. }
        | TranscriptItem::Reasoning { text } => text.as_str(),
        TranscriptItem::ToolCall { summary, name, .. } => {
            if summary.is_empty() {
                name.as_str()
            } else {
                summary.as_str()
            }
        }
        TranscriptItem::FileEdit { summary, path, .. } => {
            if summary.is_empty() {
                path.as_str()
            } else {
                summary.as_str()
            }
        }
    })
}

/// Format turn count and token totals for compact UI metadata.
pub(crate) fn transcript_stats(session: &SessionRecord) -> String {
    let turns = session.turns.len();
    let turn_word = if turns == 1 { "turn" } else { "turns" };
    let total_in: u64 = session.turns.iter().map(|t| t.tokens_in).sum();
    let total_out: u64 = session.turns.iter().map(|t| t.tokens_out).sum();
    format!("{turns} {turn_word} · {total_in} in / {total_out} out")
}

/// Directed edge representing an agent-to-agent handoff in a thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ConversationEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    pub label: String,
    pub active: bool,
    pub conversation_id: String,
}

/// One thread-rooted conversation spanning long-running agent sessions (no `Debug`: holds summaries).
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct ConversationThread {
    pub id: String,
    pub key: String,
    pub title: String,
    pub thread_ref: ThreadRef,
    pub age_minutes: u32,
    pub status: SessionStatus,
    pub summary: String,
    pub participant_ids: Vec<String>,
    pub edges: Vec<ConversationEdge>,
}

/// Lazy O(1) lookup index mapping node IDs to shared `Arc<SessionRecord>` handles.
/// Invalidated automatically before any mutable fleet lookup so `Arc::make_mut`
/// mutates in place without cloning.
#[derive(Default)]
struct SessionIndex(OnceLock<HashMap<String, Arc<SessionRecord>>>);

impl Clone for SessionIndex {
    fn clone(&self) -> Self {
        Self::default()
    }
}

impl PartialEq for SessionIndex {
    fn eq(&self, _other: &Self) -> bool {
        true
    }
}

impl Eq for SessionIndex {}

impl SessionIndex {
    fn invalidate(&mut self) {
        *self = Self::default();
    }

    fn get(&self, sessions: &[Arc<SessionRecord>], id: &str) -> Option<&Arc<SessionRecord>> {
        self.0.get_or_init(|| build_session_index(sessions)).get(id)
    }
}

fn build_session_index(sessions: &[Arc<SessionRecord>]) -> HashMap<String, Arc<SessionRecord>> {
    fn insert_recursive(
        session: &Arc<SessionRecord>,
        index: &mut HashMap<String, Arc<SessionRecord>>,
    ) {
        index
            .entry(session.id.clone())
            .or_insert_with(|| Arc::clone(session));
        for child in &session.subagents {
            insert_recursive(child, index);
        }
    }

    let mut index = HashMap::with_capacity(sessions.len());
    for session in sessions {
        insert_recursive(session, &mut index);
    }
    index
}

/// Complete session and thread dataset for one fleet (no `Debug`: holds transcripts).
#[derive(Clone, PartialEq, Eq)]
pub(crate) struct FleetData {
    pub source: FleetSource,
    pub fleet_name: String,
    pub source_note: String,
    pub sessions: Vec<Arc<SessionRecord>>,
    pub conversations: Vec<ConversationThread>,
    index: SessionIndex,
}

impl FleetData {
    pub(crate) fn new(
        source: FleetSource,
        fleet_name: String,
        source_note: String,
        sessions: Vec<Arc<SessionRecord>>,
        conversations: Vec<ConversationThread>,
    ) -> Self {
        Self {
            source,
            fleet_name,
            source_note,
            sessions,
            conversations,
            index: SessionIndex::default(),
        }
    }

    pub(crate) fn find_session(&self, id: &str) -> Option<&SessionRecord> {
        self.index.get(&self.sessions, id).map(Arc::as_ref)
    }

    pub(crate) fn find_session_arc(&self, id: &str) -> Option<Arc<SessionRecord>> {
        self.index.get(&self.sessions, id).map(Arc::clone)
    }

    pub(crate) fn find_session_mut(&mut self, id: &str) -> Option<&mut SessionRecord> {
        self.index.invalidate();
        self.sessions
            .iter_mut()
            .find_map(|session| Arc::make_mut(session).find_recursive_mut(id))
    }

    pub(crate) fn find_by_session_id_mut(
        &mut self,
        session_id: &str,
    ) -> Option<&mut SessionRecord> {
        self.index.invalidate();
        self.sessions
            .iter_mut()
            .find_map(|session| Arc::make_mut(session).find_by_session_id_mut(session_id))
    }

    pub(crate) fn find_agent_root_mut(&mut self, agent_id: &str) -> Option<&mut SessionRecord> {
        self.index.invalidate();
        self.sessions
            .iter_mut()
            .find(|session| {
                !session.role.is_mini()
                    && session.member.is_none()
                    && session.agent_id.as_deref() == Some(agent_id)
            })
            .map(Arc::make_mut)
    }

    pub(crate) fn find_crew_root_mut(
        &mut self,
        agent_id: &str,
        member: &str,
    ) -> Option<&mut SessionRecord> {
        self.index.invalidate();
        self.sessions
            .iter_mut()
            .find(|session| {
                !session.role.is_mini()
                    && session.agent_id.as_deref() == Some(agent_id)
                    && session.member.as_deref() == Some(member)
            })
            .map(Arc::make_mut)
    }

    pub(crate) fn streaming_count(&self) -> usize {
        fn count_session(session: &SessionRecord) -> usize {
            let own = usize::from(session.status == SessionStatus::Streaming);
            own + session
                .subagents
                .iter()
                .map(|child| count_session(child))
                .sum::<usize>()
        }
        self.sessions.iter().map(|s| count_session(s)).sum()
    }
}

/// Threads matching the selected age filter.
pub(crate) fn visible_conversations(
    data: &FleetData,
    filter: AgeFilter,
) -> Vec<&ConversationThread> {
    data.conversations
        .iter()
        .filter(|conversation| filter.includes_age(conversation.age_minutes))
        .collect()
}

/// Look up one thread by internal ID, canonical thread ID, or `(channel, root_id)`.
pub(crate) fn find_conversation<'a>(
    data: &'a FleetData,
    query: &str,
) -> Option<&'a ConversationThread> {
    data.conversations.iter().find(|conversation| {
        conversation.id == query
            || conversation.thread_ref.root_id == query
            || conversation.thread_ref.canonical_id() == query
    })
}

/// Look up an IRC/Slack/Teams thread by `(transport_scheme, channel, root_id)`.
pub(crate) fn find_thread_by_ref<'a>(
    data: &'a FleetData,
    scheme: &str,
    channel: &str,
    root_id: &str,
) -> Option<&'a ConversationThread> {
    data.conversations.iter().find(|conversation| {
        conversation.thread_ref.transport.scheme() == scheme
            && conversation.thread_ref.channel == channel
            && conversation.thread_ref.root_id == root_id
    })
}
