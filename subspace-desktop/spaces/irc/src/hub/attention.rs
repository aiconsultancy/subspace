//! Explicit requests are separate from unread transcript entries. Keep
//! human mentions and direct replies even on a quiet channel.
use gpui_kit::{App, Context};
use subspace_api_client::channel_status::Action;
use subspace_client_irc::{BufferKey, Line};

use crate::markup::{PrRef, Ref};
use crate::{Irc, comms::Summary, hub::Hub};

/// The longest thread root ID the API accepts, in bytes.
const MAX_THREAD_ROOT_ID: usize = 128;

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

/// A request ID is a tracker key, never an IRC message ID.
pub(crate) fn thread_root(action: &Action) -> Option<&str> {
    let root = action.thread_root_id.as_deref()?;
    (channel_reply(action)
        && (1..=MAX_THREAD_ROOT_ID).contains(&root.len())
        && root
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
    .then_some(root)
}

impl Request {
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
                    crate::reveal::reply(board, buffer, self.clone(), cx);
                    return;
                }
            }
        }
        hub.update(cx, |hub, cx| {
            hub.briefings.read(&self.fleet, &self.action);
            hub.briefings.save_receipts(cx);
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

    pub(crate) fn channel_counts(&self, key: &BufferKey, cx: &App) -> Option<(usize, usize)> {
        let page = self.briefing(key, cx);
        if page.is_none() && !self.quiet(key, cx) {
            return None;
        }
        let requests = page.map_or(0, |(route, status)| {
            self.requests(cx)
                .into_iter()
                .filter(|(fleet, action)| {
                    *fleet == route.fleet
                        && self.briefings.unread(fleet, action)
                        && status.actions.iter().any(|local| local.id == action.id)
                })
                .count()
        });
        let (messages, mentions) = self.message_counts(key, cx);
        Some((requests + messages, mentions))
    }

    pub(crate) fn message_counts(&self, key: &BufferKey, cx: &App) -> (usize, usize) {
        // A request can arrive before the first briefing. Until the route
        // is enabled, its Messages tab and buffer retain ordinary IRC counts.
        if !self.quiet(key, cx) {
            return self
                .state
                .buffer(key)
                .map_or((0, 0), |b| (b.unread, b.highlights));
        }
        let messages = self
            .state
            .buffer(key)
            .map(|buffer| {
                self.comms.projected(
                    key,
                    buffer,
                    Some((self.roster(&key.network, cx), self.state.nick(&key.network))),
                )
            })
            .unwrap_or_default();
        messages.iter().fold((0, 0), |(n, at), row| {
            (n + row.unread(), at + row.mentions_count())
        })
    }

    pub(crate) fn channel_attention(&self, key: &BufferKey, cx: &App) -> Option<(usize, bool)> {
        self.channel_counts(key, cx).map(|(n, at)| (n, at > 0))
    }

    pub(crate) fn attention_rows(&self, cx: &App, managed_only: bool) -> Vec<std::rc::Rc<Summary>> {
        let mut rows = Vec::new();
        for (key, buffer) in self.state.buffers() {
            if super::audit::is_fleet_audit(self, key, cx) {
                continue;
            }
            let managed = self.quiet(key, cx);
            if managed || !managed_only {
                rows.extend(self.comms.projected(
                    key,
                    buffer,
                    managed.then(|| (self.roster(&key.network, cx), self.state.nick(&key.network))),
                ));
            }
        }
        rows
    }

    #[cfg(test)]
    pub(crate) fn silent_line(&self, line: &Line, cx: &App) -> bool {
        self.delivery_for(line, cx) == Delivery::Silent
    }

    pub(super) fn delivery_for(&self, line: &Line, cx: &App) -> Delivery {
        if !self.quiet(&line.buffer, cx) {
            return Delivery::Standard;
        }
        let direct = line.reply_to.as_ref().is_some_and(|id| {
            self.state.buffer(&line.buffer).is_some_and(|buffer| {
                buffer
                    .entries
                    .iter()
                    .any(|e| e.line.own && e.line.id.as_ref() == Some(id))
            })
        });
        let network = &line.buffer.network;
        match crate::comms::directed(
            &self.roster(network, cx),
            self.state.nick(network),
            line,
            self.state.is_highlight(line),
            direct,
        ) {
            None => Delivery::Silent,
            Some(activity) if activity.reply => Delivery::Reply,
            Some(_) => Delivery::Mention,
        }
    }
}

#[derive(PartialEq, Eq)]
pub(super) enum Delivery {
    Standard,
    Mention,
    Reply,
    Silent,
}
