//! The issues and decisions the listed notifications are about, for the
//! rows' identifiers and the inspector, and who sent each one. A record is
//! read when its row first lists, again when a refresh or a new row says it
//! may have changed, and again after a read that failed.

use std::collections::{HashMap, HashSet};

use gpui_kit::SharedString;
use subspace_api_client::model::{
    Actor, DecisionDetail, IssueDetail, IssueSubscription, Notification, NotificationFrom,
};
use subspace_api_client::{Client, Error};
use subspace_framework::dashboard::workspace::Sender;

/// The record a notification is about: a decision when it names one, as a
/// mention in a decision does, else its issue.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum Target {
    Issue(String),
    Decision(String),
}

impl Target {
    pub(crate) fn of(notification: &Notification) -> Option<Self> {
        notification
            .decision_id
            .clone()
            .map(Self::Decision)
            .or_else(|| notification.issue_id.clone().map(Self::Issue))
    }

    /// Reads the record. Blocking: call it off the UI thread.
    pub(crate) fn read(&self, client: &Client) -> Result<Record, Error> {
        match self {
            Self::Issue(id) => client.issue(id).map(|issue| Record::Issue(Box::new(issue))),
            Self::Decision(id) => client
                .decision(id)
                .map(|decision| Record::Decision(Box::new(decision))),
        }
    }
}

/// A record as read.
pub(crate) enum Record {
    Issue(Box<IssueDetail>),
    Decision(Box<DecisionDetail>),
}

impl Record {
    /// The identifier the rows and tabs show, such as `SUB-12`.
    pub(crate) fn identifier(&self) -> Option<&str> {
        match self {
            Self::Issue(issue) => Some(&issue.fields.identifier),
            Self::Decision(decision) => decision.item.identifier.as_deref(),
        }
    }
}

enum State {
    Read(Record),
    Failed,
}

/// The records read so far, by target, and those being read.
#[derive(Default)]
pub(crate) struct Records {
    states: HashMap<Target, State>,
    pending: HashSet<Target>,
}

impl Records {
    pub(crate) fn get(&self, target: &Target) -> Option<&Record> {
        match self.states.get(target)? {
            State::Read(record) => Some(record),
            State::Failed => None,
        }
    }

    /// Whether the last read failed and no other is on its way.
    pub(crate) fn failed(&self, target: &Target) -> bool {
        matches!(self.states.get(target), Some(State::Failed)) && !self.pending.contains(target)
    }

    /// The record `notification` is about, once read.
    pub(crate) fn of(&self, notification: &Notification) -> Option<&Record> {
        self.get(&Target::of(notification)?)
    }

    /// The identifier a row shows for `notification`, empty until read.
    pub(crate) fn reference(&self, notification: &Notification) -> &str {
        self.of(notification)
            .and_then(Record::identifier)
            .unwrap_or_default()
    }

    /// The targets of `items` to read, now marked as being read: those not
    /// read, those whose read failed and those in `stale`, leaving out any
    /// being read already. A stale record shows until its new read lands.
    pub(crate) fn take_wanted<'a>(
        &mut self,
        items: impl IntoIterator<Item = &'a Notification>,
        stale: &HashSet<Target>,
    ) -> Vec<Target> {
        let mut wanted = Vec::new();
        for target in items.into_iter().filter_map(Target::of) {
            let read = matches!(self.states.get(&target), Some(State::Read(_)));
            if (!read || stale.contains(&target)) && self.pending.insert(target.clone()) {
                wanted.push(target);
            }
        }
        wanted
    }

    /// The reads landed. A failed read keeps a record read before.
    pub(crate) fn finish(&mut self, reads: Vec<(Target, Result<Record, Error>)>) {
        for (target, read) in reads {
            self.pending.remove(&target);
            match read {
                Ok(record) => _ = self.states.insert(target, State::Read(record)),
                Err(_) => _ = self.states.entry(target).or_insert(State::Failed),
            }
        }
    }

    /// Whether the person follows the issue, as its detail last said.
    pub(crate) fn following(&self, issue_id: &str) -> Option<bool> {
        match self.get(&Target::Issue(issue_id.to_owned()))? {
            Record::Issue(issue) => issue.subscription.as_ref().map(|choice| choice.subscribed),
            Record::Decision(_) => None,
        }
    }

    pub(crate) fn set_following(&mut self, issue_id: &str, subscription: IssueSubscription) {
        if let Some(State::Read(Record::Issue(issue))) =
            self.states.get_mut(&Target::Issue(issue_id.to_owned()))
        {
            issue.subscription = Some(subscription);
        }
    }
}

/// The name of whoever sent `notification`, as the API names the account.
/// An unknown account is named for its kind.
pub(crate) fn sender_name(
    notification: &Notification,
    actors: &HashMap<String, Actor>,
) -> SharedString {
    let named = notification
        .actor_user_id
        .as_ref()
        .and_then(|id| actors.get(id))
        .map(|actor| SharedString::from(actor.display_name.clone()));
    named.unwrap_or_else(|| match notification.from() {
        NotificationFrom::People => "Someone".into(),
        NotificationFrom::Agents => "An agent".into(),
    })
}

/// Who sent `notification`: a person or an agent, by name.
pub(crate) fn sender(notification: &Notification, actors: &HashMap<String, Actor>) -> Sender {
    let name = sender_name(notification, actors);
    match notification.from() {
        NotificationFrom::People => Sender::Person(name),
        NotificationFrom::Agents => Sender::Agent(name),
    }
}
