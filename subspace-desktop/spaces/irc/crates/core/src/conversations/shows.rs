//! What a client shows of a channel, in the words of the conversations.

use std::collections::BTreeMap;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use subspace_client_irc::reactions::ReactionBook;
use subspace_client_irc::{BufferKey, LineKind};

use crate::state::{Buffer, HistoryState, IrcState};
use crate::test_support::fixtures::network_id;
use crate::thread_status::{Outcome, Shown, Stage, statuses};

/// The channel as a client shows it, and what it sent since the last one.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Shows {
    sent: Vec<String>,
    topic: String,
    people: Vec<String>,
    lines: Vec<ShownLine>,
    unread: usize,
    mentions: usize,
    read_until: Option<String>,
    older: String,
    requests: BTreeMap<String, Vec<ShownRequest>>,
    reactions: BTreeMap<String, Vec<ShownReaction>>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShownLine {
    id: Option<String>,
    time: String,
    kind: String,
    from: Option<String>,
    text: String,
    reply_to: Option<String>,
    own: bool,
    mention: bool,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShownRequest {
    officer: String,
    label: String,
    stage: String,
    active: bool,
    stale: bool,
    outcome: Option<String>,
    took_ms: Option<i64>,
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct ShownReaction {
    reaction: String,
    nicks: Vec<String>,
    own: bool,
}

impl Shows {
    /// Reads the channel `key`, for which the client has `sent` these lines.
    pub(super) fn read(
        state: &IrcState,
        book: &ReactionBook,
        key: &BufferKey,
        sent: Vec<String>,
    ) -> Self {
        let buffer = state.buffer(key).cloned().unwrap_or_default();
        let mut people: Vec<_> = buffer.members.iter().map(|one| one.nick.clone()).collect();
        people.sort();
        let topic = buffer.topic.as_ref().map(|topic| topic.text.clone());
        Self {
            sent,
            topic: topic.unwrap_or_default(),
            people,
            lines: lines(&buffer),
            unread: buffer.unread,
            mentions: buffer.highlights,
            read_until: buffer.read_marker.map(time),
            older: match buffer.history.state {
                HistoryState::Idle => "available",
                HistoryState::Loading => "loading",
                HistoryState::Complete => "none",
            }
            .into(),
            requests: requests(state, &buffer),
            reactions: reactions(book, key),
        }
    }
}

fn time(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// The lines a person sees, but not our own arrivals: the server reports
/// one for every connection, and only this client shows them.
fn lines(buffer: &Buffer) -> Vec<ShownLine> {
    buffer
        .entries
        .iter()
        .filter(|entry| !buffer.folded.contains(&entry.seq))
        .filter(|entry| !(entry.line.own && entry.line.kind == LineKind::Join))
        .map(|entry| ShownLine {
            id: entry.line.id.clone(),
            time: time(entry.line.time),
            kind: match entry.line.kind {
                LineKind::Privmsg => "message".into(),
                kind => format!("{kind:?}").to_lowercase(),
            },
            from: entry.line.from.clone(),
            text: entry.line.text.clone(),
            reply_to: entry.line.reply_to.clone(),
            own: entry.line.own,
            mention: entry.highlight,
        })
        .collect()
}

fn requests(state: &IrcState, buffer: &Buffer) -> BTreeMap<String, Vec<ShownRequest>> {
    let connected = state
        .network(&network_id())
        .and_then(|network| network.held_at_connect.clone());
    statuses(buffer, connected.as_ref())
        .into_iter()
        .filter_map(|(seq, status)| {
            let id = buffer.entries.iter().find(|entry| entry.seq == seq)?;
            let agents = status.agents().iter().map(request).collect();
            Some((id.line.id.clone()?, agents))
        })
        .collect()
}

fn request(shown: &Shown) -> ShownRequest {
    let stage = match shown.stage {
        Stage::Accepted => "accepted",
        Stage::Working => "working",
        Stage::Waiting => "waiting",
        Stage::Reply => "reply",
        Stage::Delayed => "delayed",
        Stage::Done => "done",
    };
    let outcome = shown.settled.and_then(|settled| settled.outcome);
    let took = shown.settled.and_then(|settled| settled.took);
    ShownRequest {
        officer: shown.agent.clone(),
        label: shown.label.into(),
        stage: stage.into(),
        active: shown.active,
        stale: shown.stale.is_some(),
        outcome: outcome.map(|outcome| {
            match outcome {
                Outcome::Completed => "completed",
                Outcome::NoOutput => "noOutput",
                Outcome::Failed => "failed",
            }
            .into()
        }),
        took_ms: took.map(|took| took.num_milliseconds()),
    }
}

fn reactions(book: &ReactionBook, key: &BufferKey) -> BTreeMap<String, Vec<ShownReaction>> {
    book.reacted_messages(key)
        .into_iter()
        .map(|id| {
            let groups = book.reactions(key, id).into_iter();
            let shown = groups.map(|group| ShownReaction {
                own: group.mine(),
                nicks: group.reactors.into_iter().map(|one| one.nick).collect(),
                reaction: group.reaction,
            });
            (id.to_owned(), shown.collect())
        })
        .collect()
}
