//! Explicit requests are separate from unread transcript entries. Keep
//! human mentions and direct replies even on a quiet channel.
use gpui_kit::{App, Context};
use subspace_api_client::channel_status::Action;
use subspace_client_irc::{BufferKey, DECISION_QUESTION_TAG, Line, PROGRESS_TAG};

use crate::markup::{PrRef, Ref};
use crate::{Irc, comms::Summary, hub::Hub};

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct Request {
    pub fleet: String,
    pub action: Action,
    pub unread: bool,
}

/// Use the same typed destination in Comms and on the channel. Never open
/// a URL supplied as the title or reference of a request.
pub(crate) fn reference(action: &Action) -> Option<Ref> {
    match action.kind.as_str() {
        "decision" => Some(Ref::Decision(action.reference.clone())),
        "merge" | "review" => PrRef::from_key(&action.reference).map(Ref::PullRequest),
        "issue" | "question" | "approval" if action.reference != "channel" => {
            Some(Ref::Issue(action.reference.clone()))
        }
        _ => None,
    }
}

pub(crate) fn channel_reply(action: &Action) -> bool {
    action.reference == "channel" && matches!(action.kind.as_str(), "question" | "approval")
}

impl Request {
    fn reply(&self, board: &Irc, buffer: BufferKey, cx: &mut Context<Irc>) {
        let request = self.clone();
        crate::dock::with_window(board, cx, move |board, window, cx| {
            let Some(host) = board.dock.open.get(&buffer) else {
                return;
            };
            host.entity.update(cx, |conversation, cx| {
                conversation.reply_to_request(&request, window, cx);
            });
        });
    }

    pub(crate) fn open(&self, board: &mut Irc, cx: &mut Context<Irc>) {
        self.open_from(board, None, cx);
    }

    pub(crate) fn open_from(
        &self,
        board: &mut Irc,
        origin: Option<&BufferKey>,
        cx: &mut Context<Irc>,
    ) {
        let Some(hub) = board.hub.clone() else { return };
        if !hub
            .read(cx)
            .requests(cx)
            .iter()
            .any(|(fleet, action)| *fleet == self.fleet && **action == self.action)
        {
            return;
        }
        let buffer = hub.read(cx).request_buffer(&self.fleet, &self.action, cx);
        let back = origin.or(buffer.as_ref());
        match reference(&self.action) {
            Some(Ref::Decision(id)) if crate::decision_references::available(hub.read(cx), cx) => {
                crate::decision_references::open(board, &id, back, cx)
            }
            Some(Ref::Issue(id)) => crate::issues::open(&id, back, cx),
            Some(Ref::PullRequest(pr)) => {
                crate::pull_requests::open_from(&pr, back, cx);
            }
            _ => {
                let Some(buffer) = buffer else { return };
                crate::view::reveal(board, &buffer, cx);
                if channel_reply(&self.action) {
                    self.reply(board, buffer, cx);
                }
                return;
            }
        }
        hub.update(cx, |hub, cx| {
            hub.briefings.read(&self.fleet, &self.action);
            cx.notify();
        });
    }
}

pub(crate) fn requests(board: &Irc, cx: &App, all: bool, unread_only: bool) -> Vec<Request> {
    let Some(hub) = board.hub.as_ref().filter(|_| all) else {
        return Vec::new();
    };
    let hub = hub.read(cx);
    hub.requests(cx)
        .into_iter()
        .filter_map(|(fleet, action)| {
            let unread = hub.briefings.unread(fleet, action);
            (!unread_only || unread).then(|| Request {
                fleet: fleet.into(),
                action: action.clone(),
                unread,
            })
        })
        .collect()
}

impl Hub {
    pub(crate) fn request_count(&self, cx: &App) -> usize {
        self.requests(cx)
            .into_iter()
            .filter(|(f, a)| self.briefings.unread(f, a))
            .count()
    }

    pub(crate) fn channel_attention(&self, key: &BufferKey, cx: &App) -> Option<(usize, bool)> {
        if !self.quiet(key, cx) {
            return None;
        }
        let (count, mentions) = self
            .comms
            .rows()
            .filter(|r| &r.key.buffer == key && !self.represented(r, cx))
            .fold((0, false), |(n, at), r| {
                (n + r.unread(), at || r.unread_mention())
            });
        Some((count, mentions))
    }

    pub(crate) fn represented(&self, row: &Summary, cx: &App) -> bool {
        if !self.quiet(&row.key.buffer, cx) {
            return false;
        }
        let Some(buffer) = self.state.buffer(&row.key.buffer) else {
            return false;
        };
        let shown = |seq| {
            buffer
                .entries
                .iter()
                .find(|e| e.seq == seq)
                .is_some_and(|e| self.silent_line(&e.line, cx))
        };
        shown(row.preview_seq) && row.unread_lines().all(shown)
    }

    pub(crate) fn silent_line(&self, line: &Line, cx: &App) -> bool {
        if line.reply_to.is_some()
            || line
                .client_tags
                .contains_key(subspace_client_irc::RESULT_TAG)
        {
            return false;
        }
        let roster = self.roster(&line.buffer.network, cx);
        let Some(nick) = line.from.as_deref() else {
            return false;
        };
        if roster.verified(nick, line.account.as_deref()).is_none() || !self.quiet(&line.buffer, cx)
        {
            return false;
        }
        let subspace_client_irc::Target::Channel(name) = &line.buffer.target else {
            return false;
        };
        let Some(fleet) = roster.fleets().iter().find(|f| f.holds(name)) else {
            return false;
        };
        if !self.briefings.covers(&roster, nick, &fleet.id) {
            return false;
        }
        // A mention inside a verified progress or decision copy is still a copy.
        if let Some(id) = line.client_tags.get(DECISION_QUESTION_TAG) {
            return self.briefings.represents_decision(&fleet.id, id);
        }
        line.client_tags.contains_key(PROGRESS_TAG)
            || self
                .briefings
                .supersedes(&roster, nick, &fleet.id, line.time)
    }
}
