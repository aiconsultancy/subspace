//! The issues, decisions and documents the listed notifications are about, for the
//! inspector and the row menu, and who sent each one. A record is read when
//! the selection is on its row or next to it, or the pointer reaches it. It
//! is read again when a refresh, a new row or a gap in the update stream
//! said that it may have changed, and after a read that failed. An older API
//! does not send the rows' identifiers, and there every listed record is
//! read.

use std::collections::{HashMap, HashSet};

use gpui_kit::SharedString;
use subspace_api_client::model::{
    Actor, DecisionDetail, IssueDetail, IssueSubscription, Notification, NotificationFrom,
};
use subspace_api_client::{Client, Error, documents::CoreDocument};
use subspace_framework::dashboard::workspace::Sender;

/// The record a notification is about: a decision or a document when it names
/// one, as a mention there does, else its issue.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum Target {
    Issue(String),
    Decision(String),
    Document(String),
}

impl Target {
    pub(crate) fn of(notification: &Notification) -> Option<Self> {
        notification
            .decision_id
            .clone()
            .map(Self::Decision)
            .or_else(|| notification.document_id.clone().map(Self::Document))
            .or_else(|| notification.issue_id.clone().map(Self::Issue))
    }

    /// Reads the record. Blocking: call it off the UI thread.
    pub(crate) fn read(&self, client: &Client) -> Result<Record, Error> {
        match self {
            Self::Issue(id) => client.issue(id).map(|issue| Record::Issue(Box::new(issue))),
            Self::Decision(id) => client
                .decision(id)
                .map(|decision| Record::Decision(Box::new(decision))),
            Self::Document(id) => client
                .read_document_with_access(id)
                .map(|document| Record::Document(Box::new(document))),
        }
    }
}

/// A record as read.
pub(crate) enum Record {
    Issue(Box<IssueDetail>),
    Decision(Box<DecisionDetail>),
    Document(Box<CoreDocument>),
}

impl Record {
    /// The identifier the rows and tabs show, such as `SUB-12`.
    pub(crate) fn identifier(&self) -> Option<&str> {
        match self {
            Self::Issue(issue) => Some(&issue.fields.identifier),
            Self::Decision(decision) => decision.item.identifier.as_deref(),
            Self::Document(_) => None,
        }
    }
}

enum State {
    Read(Record),
    Failed,
}

/// The records read so far, by target, those being read, and those that
/// may have changed since they were read.
#[derive(Default)]
pub(crate) struct Records {
    states: HashMap<Target, State>,
    /// Those being read, and whether they have become due again since, so
    /// that the answer on its way is too old.
    pending: HashMap<Target, bool>,
    /// Read again until a read lands; the old record shows meanwhile.
    stale: HashSet<Target>,
    /// What the API confirmed while a record was being read, whose reply may
    /// be from before it.
    followed: HashMap<Target, IssueSubscription>,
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
        matches!(self.states.get(target), Some(State::Failed)) && !self.pending.contains_key(target)
    }

    /// The record `notification` is about, once read.
    pub(crate) fn of(&self, notification: &Notification) -> Option<&Record> {
        self.get(&Target::of(notification)?)
    }

    /// The identifier a row shows for `notification`: its record's, or the
    /// one it came with until the record is read. From an older API it is
    /// empty until then.
    pub(crate) fn reference<'a>(&'a self, notification: &'a Notification) -> &'a str {
        let sent = notification.record_identifier.as_ref();
        let read = self.of(notification).and_then(Record::identifier);
        read.or(sent.and_then(Option::as_deref)).unwrap_or_default()
    }

    /// The list has just brought `notification`, whose identifier is newer
    /// than the one its record was read with.
    pub(crate) fn rename(&mut self, notification: &Notification) {
        let Some(Some(identifier)) = notification.record_identifier.clone() else {
            return;
        };
        match Target::of(notification).and_then(|target| self.states.get_mut(&target)) {
            Some(State::Read(Record::Issue(issue))) => issue.fields.identifier = identifier,
            Some(State::Read(Record::Decision(decision))) => {
                decision.item.identifier = Some(identifier);
            }
            _ => {}
        }
    }

    /// The `targets` may have changed: each is due for another read.
    pub(crate) fn expire(&mut self, targets: impl IntoIterator<Item = Target>) {
        for target in targets {
            if let Some(overtaken) = self.pending.get_mut(&target) {
                *overtaken = true;
            }
            self.stale.insert(target);
        }
    }

    /// Every record read so far may have changed, as after a gap in the
    /// update stream.
    pub(crate) fn expire_all(&mut self) {
        let known = self.states.keys().chain(self.pending.keys());
        self.expire(known.cloned().collect::<Vec<_>>());
    }

    /// The targets of `items` to read, now marked as being read: those not
    /// read, those whose read failed and those due again, leaving out any
    /// being read already. An old record shows until its new read lands.
    pub(crate) fn take_wanted<'a>(
        &mut self,
        items: impl IntoIterator<Item = &'a Notification>,
    ) -> Vec<Target> {
        let mut wanted = Vec::new();
        for target in items.into_iter().filter_map(Target::of) {
            let read = matches!(self.states.get(&target), Some(State::Read(_)));
            if (!read || self.stale.contains(&target)) && !self.pending.contains_key(&target) {
                self.pending.insert(target.clone(), false);
                wanted.push(target);
            }
        }
        wanted
    }

    /// The reads landed. A failed read keeps a record read before, still
    /// stale if it was, so the next read of the list tries it again. An
    /// answer that was overtaken is not used; returns whether there was any.
    pub(crate) fn finish(&mut self, reads: Vec<(Target, Result<Record, Error>)>) -> bool {
        let mut overtaken = false;
        for (target, read) in reads {
            let followed = self.followed.remove(&target);
            if self.pending.remove(&target) == Some(true) {
                overtaken = true;
                continue;
            }
            match read {
                Ok(mut record) => {
                    if let Record::Issue(issue) = &mut record
                        && followed.is_some()
                    {
                        issue.subscription = followed;
                    }
                    self.stale.remove(&target);
                    self.states.insert(target, State::Read(record));
                }
                Err(_) => _ = self.states.entry(target).or_insert(State::Failed),
            }
        }
        overtaken
    }

    /// Whether the person follows the issue, as its detail last said.
    pub(crate) fn following(&self, issue_id: &str) -> Option<bool> {
        match self.get(&Target::Issue(issue_id.to_owned()))? {
            Record::Issue(issue) => issue.subscription.as_ref().map(|choice| choice.subscribed),
            Record::Decision(_) | Record::Document(_) => None,
        }
    }

    /// Takes in what the API confirmed, now and for a read on its way.
    pub(crate) fn set_following(&mut self, issue_id: &str, subscription: IssueSubscription) {
        let target = Target::Issue(issue_id.to_owned());
        if let Some(State::Read(Record::Issue(issue))) = self.states.get_mut(&target) {
            issue.subscription = Some(subscription);
        }
        if self.pending.contains_key(&target) {
            self.followed.insert(target, subscription);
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
