//! Resolve records in the inspector, including replies hidden from the transcript.

use std::{collections::HashSet, rc::Rc};

use chrono::{DateTime, Utc};
use gpui_kit::Context;
use subspace_client_irc::BufferKey;
use subspace_framework::contracts::{
    github::{MAX_RESOLVE, ResolvePullRequests},
    issues::Refresh,
};
use subspace_framework::dashboard::contracts;

use super::Thread;
use crate::hub::Hub;
use crate::markup::{self, Mentions, Ref};
use crate::{ID, Irc, state::Entry};

const REFRESH_SECONDS: i64 = 30;
const MAX_RECORDS: usize = 50;

#[derive(Default)]
pub(crate) struct Watch {
    last_refresh: Option<DateTime<Utc>>,
    content: Option<(Visible, Keys)>,
}

pub(crate) fn new_interval(last: DateTime<Utc>, now: DateTime<Utc>) -> bool {
    last.timestamp().div_euclid(REFRESH_SECONDS) != now.timestamp().div_euclid(REFRESH_SECONDS)
}

struct Visible {
    thread: Rc<Thread>,
    mentions: Mentions,
    limit: usize,
}

pub(crate) fn schedule(
    board: &Irc,
    buffer: &BufferKey,
    thread: &Rc<Thread>,
    cx: &mut Context<Irc>,
) {
    if !board.active {
        return;
    }
    let Some(hub) = &board.hub else { return };
    let visible = Visible {
        thread: thread.clone(),
        mentions: crate::conversation::mentions_in(hub.read(cx), buffer, cx),
        limit: board.threads.visible_replies(buffer),
    };
    let board = board.me.clone();
    cx.defer(move |cx| {
        _ = board.update(cx, |board, cx| {
            if !board.active || !board.dock.members_open() {
                return;
            }
            let Some(hub) = board.hub.clone() else { return };
            let now = hub.read(cx).now;
            let (keys, refresh) = board.thread_references.demand(visible, now);
            hub.update(cx, |hub, cx| {
                if refresh {
                    refresh_visible(hub, keys, cx);
                }
                keys.request(hub, cx);
            });
        });
    });
}

impl Visible {
    fn matches(&self, other: &Self) -> bool {
        Rc::ptr_eq(&self.thread, &other.thread)
            && self.limit == other.limit
            && self.mentions == other.mentions
    }

    fn keys(&self) -> Keys {
        let entries = std::iter::once(&self.thread.root)
            .chain(self.thread.replies.iter().rev().take(self.limit));
        Keys::collect(entries, &self.mentions)
    }
}

impl Watch {
    fn demand(&mut self, visible: Visible, now: DateTime<Utc>) -> (&Keys, bool) {
        let refresh = self
            .last_refresh
            .is_some_and(|last| new_interval(last, now));
        self.last_refresh = Some(now);
        if self
            .content
            .as_ref()
            .is_some_and(|(last, _)| !last.matches(&visible))
        {
            self.content = None;
        }
        let (_, keys) = self.content.get_or_insert_with(|| {
            let keys = visible.keys();
            (visible, keys)
        });
        (keys, refresh)
    }
}

#[derive(Default)]
struct Keys {
    issues: Vec<String>,
    pull_requests: Vec<String>,
    decisions: Vec<String>,
}

impl Keys {
    fn collect<'a>(entries: impl Iterator<Item = &'a Entry>, mentions: &Mentions) -> Self {
        let mut keys = Self::default();
        let mut seen_prs = HashSet::new();
        for entry in entries {
            let text = &entry.line.text;
            let rendered = markup::rich(text, mentions);
            for reference in markup::references(text, mentions, rendered.as_ref()) {
                let (items, key) = match reference {
                    Ref::Issue(id) => (&mut keys.issues, id),
                    Ref::PullRequest(pr) => {
                        if seen_prs.insert(pr.key.clone()) {
                            keys.pull_requests.push(pr.key);
                        }
                        continue;
                    }
                    Ref::Decision(id) => (&mut keys.decisions, id),
                    _ => continue,
                };
                if items.len() < MAX_RECORDS && !items.contains(&key) {
                    items.push(key);
                }
            }
        }
        keys
    }

    fn request(&self, hub: &mut Hub, cx: &mut Context<Hub>) {
        crate::issues::want(hub, self.issues.clone(), cx);
        crate::pull_requests::want(hub, self.pull_requests.clone(), cx);
        crate::decision_references::want(hub, self.decisions.clone(), cx);
    }
}

fn refresh_visible(hub: &Hub, keys: &Keys, cx: &mut Context<Hub>) {
    let issue_request = issue_refresh(hub, &keys.issues);
    if let Some(request) = issue_request {
        _ = contracts::request(ID, &request, cx);
    }
    for batch in keys.pull_requests.chunks(MAX_RESOLVE) {
        _ = contracts::request(ID, &ResolvePullRequests::new(batch).refresh(), cx);
    }
}

fn issue_refresh(hub: &Hub, keys: &[String]) -> Option<Refresh> {
    let scope = hub.issues.scope()?;
    (!keys.is_empty()).then(|| Refresh::new(&scope.profile_id, keys.iter().cloned()))
}
