//! Explicit requests are separate from unread transcript entries. Keep
//! unclassified mentions and direct replies even on a quiet channel.
use gpui_kit::{App, Context};
use subspace_api_client::channel_status::Action;
use subspace_client_irc::{BufferKey, DECISION_QUESTION_TAG, Line, PROGRESS_TAG};

use crate::{Irc, comms::Summary, hub::Hub};

#[derive(Clone)]
pub(crate) struct Request {
    pub fleet: String,
    pub action: Action,
    pub unread: bool,
}

impl Request {
    pub(crate) fn open(&self, board: &mut Irc, cx: &mut Context<Irc>) {
        let Some(hub) = board.hub.clone() else { return };
        if !hub
            .read(cx)
            .requests(cx)
            .iter()
            .any(|(fleet, action)| *fleet == self.fleet && **action == self.action)
        {
            return;
        }
        let buffer = hub
            .read(cx)
            .request_buffer(&self.fleet, &self.action.id, cx);
        match self.action.kind.as_str() {
            "decision" if crate::decision_references::available(hub.read(cx), cx) => {
                crate::decision_references::open(board, &self.action.reference, buffer.as_ref(), cx)
            }
            "issue" => crate::issues::open(&self.action.reference, buffer.as_ref(), cx),
            _ => {
                if let Some(buffer) = buffer {
                    crate::view::reveal(board, &buffer, cx);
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
                .is_some_and(|e| !e.highlight && self.silent_line(&e.line, cx))
        };
        shown(row.preview_seq) && row.unread_lines().all(shown)
    }

    pub(crate) fn silent_line(&self, line: &Line, cx: &App) -> bool {
        if self.state.is_highlight(line) || line.reply_to.is_some() {
            return false;
        }
        if !line.client_tags.contains_key(DECISION_QUESTION_TAG)
            && !line.client_tags.contains_key(PROGRESS_TAG)
        {
            return false;
        }
        self.covers_update(line, cx)
    }

    fn covers_update(&self, line: &Line, cx: &App) -> bool {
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
        self.briefings.covers(&roster, nick, &fleet.id)
            && line
                .client_tags
                .get(DECISION_QUESTION_TAG)
                .is_none_or(|reference| self.briefings.represents_decision(&fleet.id, reference))
    }
}
