//! Comments on the open decision: root comments oldest first, each with
//! its replies on demand, and a composer for a new comment, a reply or an
//! edit. Every write sends the version shown and is attempted once; a
//! refused write keeps its text. @mentions complete from the project's
//! people through the Framework's [`MentionCompletion`].

mod actions;
mod delete;
mod drafts;
mod reads;
mod row;
pub(crate) mod view;
mod writes;

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Instant;

use gpui_kit::{AppContext as _, Context, Entity, Subscription, Task, Window};
use subspace_api_client::Error;
use subspace_api_client::decision_comments::DecisionCommentError;
use subspace_api_client::mentions::MentionCandidate;
use subspace_api_client::mentions::completion::member_markup;
use subspace_api_client::model::{DecisionComment, Page};
use subspace_framework::dashboard::composer::mention::{MentionCompletion, MentionPeople};
use subspace_framework::dashboard::composer::{Composer, ComposerEvent};

use crate::Decisions;
use crate::load::{self, Lease};

/// What to read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Read {
    Roots {
        decision: String,
        cursor: Option<String>,
    },
    Replies {
        decision: String,
        root: String,
        cursor: Option<String>,
    },
}

/// What to write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Write {
    Post {
        decision: String,
        body: String,
        parent: Option<String>,
    },
    Edit {
        decision: String,
        comment: String,
        version: i64,
        body: String,
    },
    Delete {
        decision: String,
        comment: String,
        version: i64,
    },
}

type ReadComments =
    Arc<dyn Fn(&Read, Option<&Lease>) -> Result<Page<DecisionComment>, Error> + Send + Sync>;
type WriteComment = Arc<
    dyn Fn(&Write, Option<&Lease>) -> Result<Option<DecisionComment>, DecisionCommentError>
        + Send
        + Sync,
>;
type ReadPeople = Arc<dyn Fn(&str, Option<&Lease>) -> Option<Vec<MentionCandidate>> + Send + Sync>;

/// How the Space reads and writes comments; tests replace it.
#[derive(Clone)]
pub(crate) struct Service {
    pub(crate) read: ReadComments,
    pub(crate) write: WriteComment,
    pub(crate) people: ReadPeople,
}

impl Service {
    /// The signed-in account's Subspace API.
    pub(crate) fn api() -> Self {
        Self {
            read: Arc::new(|read, lease| {
                let client = load::bound_client(lease)?;
                let page = match read {
                    Read::Roots { decision, cursor } => {
                        client.decision_comments(decision, cursor.as_deref())
                    }
                    Read::Replies {
                        decision,
                        root,
                        cursor,
                    } => client.decision_comment_replies(decision, root, cursor.as_deref()),
                }?;
                still_signed_in(lease).map_err(|_| Error::SignInNeeded)?;
                Ok(page)
            }),
            write: Arc::new(|write, lease| {
                let client = load::bound_client(lease).map_err(|_| DecisionCommentError::SignIn)?;
                send(&client, write)
            }),
            people: Arc::new(|project, lease| {
                let people = load::bound_client(lease)
                    .ok()?
                    .mention_candidates(Some(project))
                    .ok()?;
                still_signed_in(lease).ok().map(|()| people)
            }),
        }
    }
}

fn send(
    client: &subspace_api_client::Client,
    write: &Write,
) -> Result<Option<DecisionComment>, DecisionCommentError> {
    match write {
        Write::Post {
            decision,
            body,
            parent,
        } => client
            .post_decision_comment(decision, body, parent.as_deref())
            .map(Some),
        Write::Edit {
            decision,
            comment,
            version,
            body,
        } => client
            .edit_decision_comment(decision, comment, *version, body)
            .map(Some),
        Write::Delete {
            decision,
            comment,
            version,
        } => client
            .delete_decision_comment(decision, comment, *version)
            .map(|()| None),
    }
}

fn still_signed_in(lease: Option<&Lease>) -> Result<(), ()> {
    if lease.is_some_and(Lease::moved) {
        Err(())
    } else {
        Ok(())
    }
}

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

/// Which composer a write came from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Slot {
    Root,
    Reply(String),
    Edit(String),
    Delete(String),
}

impl Slot {
    /// The root comment a reply goes under.
    fn root(&self) -> Option<&str> {
        match self {
            Slot::Reply(root) => Some(root),
            _ => None,
        }
    }
}

/// A composer with mention completion, and what its submit does.
pub(crate) struct Draft {
    pub(crate) view: Entity<MentionCompletion>,
    pub(crate) composer: Entity<Composer>,
    _events: Subscription,
}

/// The open decision's comments.
pub(crate) struct Comments {
    pub(crate) decision: String,
    pub(crate) roots: Vec<DecisionComment>,
    pub(crate) next: Option<String>,
    pub(crate) status: Status,
    pub(crate) threads: HashMap<String, Thread>,
    pub(crate) root: Draft,
    pub(crate) reply: Option<(String, Draft)>,
    /// The comment being edited, at the version the edit started from.
    pub(crate) edit: Option<(String, i64, Draft)>,
    /// A comment waiting for its delete to be confirmed.
    pub(crate) deleting: Option<String>,
    /// The slot a write is in flight for.
    pub(crate) sending: Option<Slot>,
    /// Why the last write from a slot was refused.
    pub(crate) notice: Option<(Slot, String)>,
    pub(crate) reads: u64,
    /// When the first page of comments last landed.
    pub(crate) read_at: Option<Instant>,
    _read: Option<Task<()>>,
    /// Load more comments, apart from a refresh's first page.
    _page: Option<Task<()>>,
    _more: HashMap<String, Task<()>>,
    _write: Option<Task<()>>,
}

impl Comments {
    fn new(
        decision: String,
        people: &Entity<MentionPeople>,
        window: &mut Window,
        cx: &mut Context<Decisions>,
    ) -> Self {
        let root = draft(Slot::Root, people, "", window, cx);
        Self {
            decision,
            roots: Vec::new(),
            next: None,
            status: Status::Loading,
            threads: HashMap::new(),
            root,
            reply: None,
            edit: None,
            deleting: None,
            sending: None,
            notice: None,
            reads: 0,
            read_at: None,
            _read: None,
            _page: None,
            _more: HashMap::new(),
            _write: None,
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

    pub(crate) fn notice_for(&self, slot: &Slot) -> Option<&str> {
        self.notice
            .as_ref()
            .filter(|(at, _)| at == slot)
            .map(|(_, words)| words.as_str())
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

/// A composer for `slot`, starting from `text`.
pub(crate) fn draft(
    slot: Slot,
    people: &Entity<MentionPeople>,
    text: &str,
    window: &mut Window,
    cx: &mut Context<Decisions>,
) -> Draft {
    let (label, placeholder, submit) = match slot {
        Slot::Root => (
            "New comment",
            "Leave a comment. Type @ to mention someone.",
            "Comment",
        ),
        Slot::Reply(_) => ("Reply", "Write a reply", "Reply"),
        Slot::Edit(_) | Slot::Delete(_) => ("Edit comment", "Edit the comment", "Save"),
    };
    let composer = cx.new(|cx| {
        let mut composer = Composer::new(label, placeholder, window, cx);
        composer.set_retained(matches!(slot, Slot::Root), cx);
        composer.set_submit_label(submit, cx);
        composer.set_text(text, window, cx);
        composer
    });
    let view = cx.new(|cx| {
        MentionCompletion::new(composer.clone(), people.clone(), member_markup, window, cx)
    });
    let events = cx.subscribe_in(
        &composer,
        window,
        move |this, _, event, window, cx| match event {
            ComposerEvent::Submit(text) => this.submit_comment(slot.clone(), text, window, cx),
            ComposerEvent::Cancel => this.cancel_comment(&slot, window, cx),
        },
    );
    Draft {
        view,
        composer,
        _events: events,
    }
}
