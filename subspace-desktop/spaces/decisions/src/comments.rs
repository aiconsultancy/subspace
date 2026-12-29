//! Comments on the open decision: root comments oldest first, each with
//! its replies on demand, and composers for a new comment, replies and
//! edits. Every write sends the version shown and is attempted once; a
//! refused write keeps its text. @mentions complete from the project's
//! people through the Framework's [`MentionCompletion`]. Drafts, and a
//! write sent from them, stay with their decision while the person browses
//! others.

mod actions;
mod delete;
mod drafts;
pub(crate) mod jump;
mod live;
mod reads;
mod row;
mod service;
pub(crate) mod view;
mod writes;

use std::collections::HashMap;
use std::time::Instant;

use gpui_kit::{App, Entity, Subscription, Task};
use subspace_api_client::model::DecisionComment;
use subspace_framework::dashboard::composer::Composer;
use subspace_framework::dashboard::composer::mention::MentionCompletion;

pub(crate) use live::Follow;
pub(crate) use service::{Read, Service, Write};

/// How the first page of root comments went.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Status {
    Loading,
    Ready,
    Failed(String),
    /// The server has no comments for decisions: the section stays hidden.
    Unsupported,
}

/// A root comment's replies, read when the thread opens.
#[derive(Default)]
pub(crate) struct Thread {
    pub(crate) items: Vec<DecisionComment>,
    pub(crate) next: Option<String>,
    pub(crate) open: bool,
    pub(crate) loading: bool,
    pub(crate) failed: bool,
}

/// A composer: the new comment's, a reply's under its root, or an edit's.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Slot {
    Root,
    Reply(String),
    Edit(String),
}

impl Slot {
    /// The root comment a reply goes under.
    fn root(&self) -> Option<&str> {
        match self {
            Slot::Reply(root) => Some(root),
            Slot::Root | Slot::Edit(_) => None,
        }
    }
}

/// Where a write came from, and so where its notice shows: a composer, or
/// a comment's delete confirmation.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Origin {
    Composer(Slot),
    Delete(String),
}

/// A composer with mention completion, and what its submit does.
pub(crate) struct Draft {
    pub(crate) view: Entity<MentionCompletion>,
    pub(crate) composer: Entity<Composer>,
    _events: Subscription,
}

/// One decision's composers and the write sent from them. The new
/// comment's composer is always there; replies and edits are open by
/// comment, so opening one keeps the others. They stay with the decision
/// while another is shown, so a write in flight lands in them.
pub(crate) struct Drafts {
    pub(crate) root: Draft,
    /// Reply composers by the root comment they answer.
    pub(crate) replies: HashMap<String, Draft>,
    /// Edit composers by comment, at the version each edit started from.
    pub(crate) edits: HashMap<String, (i64, Draft)>,
    /// Where the write in flight came from.
    pub(crate) sending: Option<Origin>,
    /// Why the last write from an origin was refused.
    pub(crate) notice: Option<(Origin, String)>,
    _write: Option<Task<()>>,
}

impl Drafts {
    fn new(root: Draft) -> Self {
        Self {
            root,
            replies: HashMap::new(),
            edits: HashMap::new(),
            sending: None,
            notice: None,
            _write: None,
        }
    }

    /// The composer for `slot`, while it is open.
    pub(crate) fn composer(&self, slot: &Slot) -> Option<Entity<Composer>> {
        match slot {
            Slot::Root => Some(&self.root),
            Slot::Reply(root) => self.replies.get(root),
            Slot::Edit(id) => self.edits.get(id).map(|(_, draft)| draft),
        }
        .map(|draft| draft.composer.clone())
    }

    /// Whether nothing would be lost by dropping these drafts: no text and
    /// no write waiting to land.
    fn idle(&self, cx: &App) -> bool {
        self.sending.is_none()
            && self.replies.is_empty()
            && self.edits.is_empty()
            && self.root.composer.read(cx).text(cx).trim().is_empty()
    }
}

/// The open decision's comments.
pub(crate) struct Comments {
    pub(crate) decision: String,
    pub(crate) roots: Vec<DecisionComment>,
    pub(crate) next: Option<String>,
    pub(crate) status: Status,
    pub(crate) threads: HashMap<String, Thread>,
    pub(crate) drafts: Drafts,
    /// A comment waiting for its delete to be confirmed.
    pub(crate) deleting: Option<String>,
    pub(crate) reads: u64,
    /// When the first page of comments last landed.
    pub(crate) read_at: Option<Instant>,
    _read: Option<Task<()>>,
    /// Load more comments, apart from a refresh's first page.
    _page: Option<Task<()>>,
    _more: HashMap<String, Task<()>>,
}

impl Comments {
    fn new(decision: String, drafts: Drafts) -> Self {
        Self {
            decision,
            roots: Vec::new(),
            next: None,
            status: Status::Loading,
            threads: HashMap::new(),
            drafts,
            deleting: None,
            reads: 0,
            read_at: None,
            _read: None,
            _page: None,
            _more: HashMap::new(),
        }
    }

    /// The comment `id`, a root or a loaded reply.
    pub(crate) fn find_mut(&mut self, id: &str) -> Option<&mut DecisionComment> {
        let threads = self
            .threads
            .values_mut()
            .flat_map(|thread| &mut thread.items);
        self.roots
            .iter_mut()
            .chain(threads)
            .find(|comment| comment.id == id)
    }

    pub(crate) fn find(&self, id: &str) -> Option<&DecisionComment> {
        let threads = self.threads.values().flat_map(|thread| &thread.items);
        self.roots
            .iter()
            .chain(threads)
            .find(|comment| comment.id == id)
    }

    pub(crate) fn notice_for(&self, origin: &Origin) -> Option<&str> {
        self.drafts
            .notice
            .as_ref()
            .filter(|(at, _)| at == origin)
            .map(|(_, words)| words.as_str())
    }

    /// The edit composer for comment `id`, while it is open.
    pub(crate) fn editing(&self, id: &str) -> Option<&Draft> {
        self.drafts.edits.get(id).map(|(_, draft)| draft)
    }
}

/// Adds `page` after `items`, leaving out comments already there.
pub(crate) fn merge(items: &mut Vec<DecisionComment>, page: Vec<DecisionComment>) {
    for comment in page {
        match items.iter_mut().find(|known| known.id == comment.id) {
            Some(known) => *known = comment,
            None => items.push(comment),
        }
    }
}
