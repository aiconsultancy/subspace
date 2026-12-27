//! Conversations with an IRC server that the web app's chat client also
//! holds to: `subspace-web/src/lib/irc/conversations/*.json`. Each file is
//! what the server sends and what the person does, with the channel as both
//! clients must then show it. This client decides what is right. After a
//! deliberate change to it, or to write the `expect` steps of a new
//! conversation, run
//! `UPDATE_CONVERSATIONS=1 cargo test -p subspace-irc-core conversations`,
//! then `pnpm format` and the tests in `subspace-web`.

use std::collections::BTreeMap;
use std::path::PathBuf;

use chrono::{DateTime, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use subspace_client_irc::reactions::ReactionBook;
use subspace_client_irc::test_support::{Answer, Rehearsal};
use subspace_client_irc::{
    BufferKey, Command, ConnectionStatus, Event, LineKind, NetworkConfig, Update,
};

use crate::state::{Buffer, HistoryState, IrcState};
use crate::test_support::fixtures::{at, channel, config, network_id};
use crate::thread_status::{Outcome, Shown, Stage, statuses};

const CHANNEL: &str = "#ops";
const NICK: &str = "mira";
const CAPS: &str = "account-tag batch draft/chathistory draft/event-playback \
    draft/multiline=max-bytes=4096,max-lines=100 draft/read-marker echo-message \
    labeled-response message-tags server-time standard-replies";
/// What both clients send in the same words. The rest, such as `WHO`,
/// differs with what each of them shows.
const COMPARED: [&str; 5] = ["BATCH", "CHATHISTORY", "JOIN", "MARKREAD", "PRIVMSG"];

#[derive(Debug, Serialize, Deserialize)]
struct Conversation {
    about: String,
    steps: Vec<Step>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Step {
    /// A connection opens, after any earlier one is lost; these are the
    /// server's lines once the sign-in is accepted.
    Connect(Vec<String>),
    Receive(Vec<String>),
    Send {
        text: String,
        reply_to: Option<String>,
    },
    MarkRead(bool),
    Expect(Option<Shows>),
}

/// The channel as a client shows it, and what it sent since the last one.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Shows {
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

/// One client: its session, and the state its app keeps.
struct Client {
    session: Option<Rehearsal>,
    state: IrcState,
    reactions: ReactionBook,
    sent: Vec<String>,
}

impl Client {
    fn new() -> Self {
        Self {
            session: None,
            state: IrcState::new(&[person()], Vec::new()),
            reactions: ReactionBook::new(),
            sent: Vec::new(),
        }
    }

    fn connect(&mut self, lines: &[String]) {
        if let Some(session) = &mut self.session {
            let events = session.reconnect();
            self.apply(events);
            self.apply(vec![Event::Status {
                network: network_id(),
                status: ConnectionStatus::Disconnected,
            }]);
        } else {
            self.session = Some(Rehearsal::registering(person(), CAPS, at(0)));
        }
        self.receive(lines);
    }

    fn receive(&mut self, lines: &[String]) {
        for line in lines {
            let answer = self.session().receive(line);
            self.take(answer);
        }
    }

    fn command(&mut self, command: Command) {
        let answer = self.session().command(command);
        self.take(answer);
    }

    fn session(&mut self) -> &mut Rehearsal {
        self.session.as_mut().expect("the first step connects")
    }

    fn take(&mut self, answer: Answer) {
        let sent = answer.wire.iter().filter_map(|line| compared(line));
        self.sent.extend(sent);
        self.apply(answer.events);
        for update in answer.updates {
            if let Update::Reaction(reaction) = update {
                self.reactions.apply(&reaction);
            }
        }
    }

    fn apply(&mut self, events: Vec<Event>) {
        for event in events {
            self.reactions.observe(&event);
            self.state.apply(event, at(0));
        }
    }

    fn shows(&mut self) -> Shows {
        let key = room();
        let connected = self
            .state
            .network(&network_id())
            .and_then(|network| network.held_at_connect.clone());
        let buffer = self.state.buffer(&key).cloned().unwrap_or_default();
        let mut people: Vec<_> = buffer.members.iter().map(|one| one.nick.clone()).collect();
        people.sort();
        let topic = buffer.topic.as_ref().map(|topic| topic.text.clone());
        let requests = statuses(&buffer, connected.as_ref())
            .into_iter()
            .filter_map(|(seq, status)| {
                let id = buffer.entries.iter().find(|entry| entry.seq == seq)?;
                let agents = status.agents().iter().map(request).collect();
                Some((id.line.id.clone()?, agents))
            })
            .collect();
        Shows {
            sent: std::mem::take(&mut self.sent),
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
            requests,
            reactions: self.shown_reactions(&key),
        }
    }

    fn shown_reactions(&self, key: &BufferKey) -> BTreeMap<String, Vec<ShownReaction>> {
        self.reactions
            .reacted_messages(key)
            .into_iter()
            .map(|id| {
                let groups = self.reactions.reactions(key, id).into_iter();
                let shown = groups.map(|group| ShownReaction {
                    own: group.mine(),
                    nicks: group.reactors.into_iter().map(|one| one.nick).collect(),
                    reaction: group.reaction,
                });
                (id.to_owned(), shown.collect())
            })
            .collect()
    }
}

fn person() -> NetworkConfig {
    let mut config = config();
    config.nickname = NICK.into();
    config.channels = vec![CHANNEL.into()];
    config
}

fn room() -> BufferKey {
    channel(CHANNEL)
}

fn time(time: DateTime<Utc>) -> String {
    time.to_rfc3339_opts(SecondsFormat::Millis, true)
}

/// `line` when both clients send it, without the names each client makes
/// up for its own labels and batches.
fn compared(line: &str) -> Option<String> {
    let (tags, body) = match line.strip_prefix('@') {
        Some(tagged) => tagged.split_once(' ')?,
        None => ("", line),
    };
    if !COMPARED.contains(&body.split(' ').next()?) {
        return None;
    }
    let tags: Vec<_> = tags
        .split(';')
        .filter(|tag| !tag.is_empty() && !tag.starts_with("label="))
        .map(|tag| match tag.starts_with("batch=") {
            true => "batch=sent",
            false => tag,
        })
        .collect();
    let body = match body.strip_prefix("BATCH ") {
        Some(batch) => {
            let rest = batch.split_once(' ').map_or("", |(_, rest)| rest);
            format!("BATCH {}sent {rest}", &batch[..1])
                .trim_end()
                .to_owned()
        }
        None => body.to_owned(),
    };
    Some(match tags.is_empty() {
        true => body,
        false => format!("@{} {body}", tags.join(";")),
    })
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

fn files() -> Vec<PathBuf> {
    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../subspace-web/src/lib/irc/conversations");
    let mut files: Vec<_> = std::fs::read_dir(folder)
        .expect("the web app's conversations")
        .map(|entry| entry.expect("a conversation").path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .collect();
    files.sort();
    files
}

#[test]
fn both_clients_show_the_same_conversations() {
    let update = std::env::var_os("UPDATE_CONVERSATIONS").is_some();
    let files = files();
    assert!(!files.is_empty(), "there are conversations to hold");
    for path in files {
        let text = std::fs::read_to_string(&path).expect("a readable conversation");
        let mut conversation: Conversation = serde_json::from_str(&text)
            .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
        let mut client = Client::new();
        for (index, step) in conversation.steps.iter_mut().enumerate() {
            match step {
                Step::Connect(lines) => client.connect(lines),
                Step::Receive(lines) => client.receive(lines),
                Step::Send { text, reply_to } => client.command(Command::SendText {
                    buffer: room(),
                    id: 1,
                    text: text.clone(),
                    action: false,
                    reply_to: reply_to.clone(),
                }),
                Step::MarkRead(_) => {
                    if let Some(time) = client.state.mark_read(&room()) {
                        let buffer = room();
                        client.command(Command::MarkRead { buffer, time });
                    }
                }
                Step::Expect(expected) => {
                    let shows = client.shows();
                    if update {
                        *expected = Some(shows);
                    } else {
                        let place = format!("{}, step {}", path.display(), index + 1);
                        assert_eq!(Some(&shows), expected.as_ref(), "{place}");
                    }
                }
            }
        }
        if update {
            let text = serde_json::to_string_pretty(&conversation).expect("plain JSON");
            std::fs::write(&path, text + "\n").expect("a writable conversation");
        }
    }
}
