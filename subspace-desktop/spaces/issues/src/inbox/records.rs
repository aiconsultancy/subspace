//! The issues, decisions and documents the listed notifications are about, for the
//! inspector and the row menu, and who sent each one. A record is read when
//! the selection is on its row or next to it, or the pointer reaches it. It
//! is read again when a refresh, a new row or a gap in the update stream
//! said that it may have changed, and after a read that failed. So is one
//! that the list names otherwise, wherever its row is: either may be the
//! older, and only a new read tells. An older API does not send the rows'
//! identifiers, and there every listed record is read.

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

/// A read of a record that is on its way.
struct Asked {
    /// What its row showed then.
    identifier: String,
    /// The record has become due again since, so the answer is too old.
    overtaken: bool,
}

/// The records read so far, by target, those being read, and those that
/// may have changed since they were read.
#[derive(Default)]
pub(crate) struct Records {
    states: HashMap<Target, State>,
    pending: HashMap<Target, Asked>,
    /// Read again until a read lands; the old record shows meanwhile.
    stale: HashSet<Target>,
    /// The stale ones that the list named otherwise.
    disputed: HashSet<Target>,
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
    /// one it came with while there is no record. From an older API it is
    /// empty until then.
    pub(crate) fn reference<'a>(&'a self, notification: &'a Notification) -> &'a str {
        let sent = notification.record_identifier.as_ref();
        let read = self.of(notification).and_then(Record::identifier);
        read.or(sent.and_then(Option::as_deref)).unwrap_or_default()
    }

    /// The list now names the record of `notification` as it did not before.
    /// A record, or a read on its way, that knows it by another identifier is
    /// due again. Nothing tells which of them is older, so the new read
    /// decides, and a list that repeats itself starts no other.
    pub(crate) fn compare(&mut self, notification: &Notification) {
        let Some(Some(sent)) = &notification.record_identifier else {
            return;
        };
        let Some(target) = Target::of(notification) else {
            return;
        };
        let asked = self.pending.get(&target);
        let asked = asked.map(|read| read.identifier.as_str());
        let read = self.get(&target).and_then(Record::identifier);
        if [asked, read]
            .into_iter()
            .flatten()
            .any(|known| known != sent)
        {
            self.disputed.insert(target.clone());
            self.expire([target]);
        }
    }

    /// Whether the list named the record of `notification` otherwise, and no
    /// read has landed since.
    pub(crate) fn disputed(&self, notification: &Notification) -> bool {
        Target::of(notification).is_some_and(|target| self.disputed.contains(&target))
    }

    /// The `targets` may have changed: each is due for another read.
    pub(crate) fn expire(&mut self, targets: impl IntoIterator<Item = Target>) {
        for target in targets {
            if let Some(read) = self.pending.get_mut(&target) {
                read.overtaken = true;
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
        for item in items {
            let Some(target) = Target::of(item) else {
                continue;
            };
            let due = self.get(&target).is_none() || self.stale.contains(&target);
            if due && !self.pending.contains_key(&target) {
                let asked = Asked {
                    identifier: self.reference(item).to_owned(),
                    overtaken: false,
                };
                self.pending.insert(target.clone(), asked);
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
            let asked = self.pending.remove(&target);
            if asked.is_some_and(|read| read.overtaken) {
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
                    self.disputed.remove(&target);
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
