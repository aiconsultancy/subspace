//! This client, as a conversation plays it: a session with no socket, and
//! the state the app keeps of it.

use subspace_client_irc::reactions::ReactionBook;
use subspace_client_irc::test_support::{Answer, Rehearsal};
use subspace_client_irc::{BufferKey, Command, ConnectionStatus, Event, NetworkConfig, Update};

use super::Step;
use super::shows::Shows;
use crate::state::IrcState;
use crate::test_support::fixtures::{at, channel, config, network_id};

const CHANNEL: &str = "#ops";
const NICK: &str = "mira";
const CAPS: &str = "account-tag batch draft/chathistory draft/event-playback \
    draft/multiline=max-bytes=4096,max-lines=100 draft/read-marker echo-message \
    labeled-response message-tags server-time standard-replies";
/// What both clients send in the same words. The rest, such as `WHO`,
/// differs with what each of them shows.
const COMPARED: [&str; 5] = ["BATCH", "CHATHISTORY", "JOIN", "MARKREAD", "PRIVMSG"];

/// One client: its session, and the state its app keeps.
pub(super) struct Client {
    session: Option<Rehearsal>,
    state: IrcState,
    reactions: ReactionBook,
    sent: Vec<String>,
}

impl Client {
    pub(super) fn new() -> Self {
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

    /// Has the server or the person do what a step says.
    pub(super) fn perform(&mut self, step: &Step) {
        match step {
            Step::Connect(lines) => self.connect(lines),
            Step::Receive(lines) => self.receive(lines),
            Step::Send { text, reply_to } => self.command(Command::SendText {
                buffer: room(),
                id: 1,
                text: text.clone(),
                action: false,
                reply_to: reply_to.clone(),
            }),
            Step::MarkRead(_) => self.mark_read(),
            Step::Expect(_) => {}
        }
    }

    fn mark_read(&mut self) {
        let buffer = room();
        if let Some(time) = self.state.mark_read(&buffer) {
            self.command(Command::MarkRead { buffer, time });
        }
    }

    pub(super) fn shows(&mut self) -> Shows {
        let sent = std::mem::take(&mut self.sent);
        Shows::read(&self.state, &self.reactions, &room(), sent)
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
