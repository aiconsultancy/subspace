//! One document's threads and the person's unsent text, for every window that
//! shows the document. Reads replace each other. A write that lands drops the
//! read that began before it, which would bring the threads as they were.

use std::{collections::HashMap, sync::Arc};

use gpui_kit::{AppContext as _, Context, EventEmitter, Task};
use subspace_api_client::{
    Client, Error,
    documents::{DocumentComment, DocumentThread},
    model::Me,
};

use super::{Draft, Place, Slot};
use crate::requests::{AccountScope, transient_read};

const CHANGED: &str = "Someone changed this comment while you were editing. Its current text now shows; save again to replace it with yours.";

/// Something was written, or refused. It may have changed the document too: a
/// comment follows it, and a refusal says that something else changed.
pub(super) struct Wrote;

pub(crate) struct Discussion {
    pub(super) document: String,
    pub(super) scope: AccountScope,
    /// The person who is signed in, once a read has said.
    pub(super) me: Option<Me>,
    /// Oldest first, or `None` until they are read.
    pub(super) threads: Option<Arc<Vec<DocumentThread>>>,
    /// Counts what changed the threads or the passage of the new comment, for
    /// what is worked out from them.
    pub(super) changes: u64,
    pub(super) error: Option<String>,
    pub(super) drafts: HashMap<Slot, Draft>,
    pub(super) sending: Option<Place>,
    pub(super) refused: Option<(Place, String)>,
    /// Only true after a positive capability check.
    pub(super) served: bool,
    pub(super) read: Option<Task<()>>,
    pub(super) write: Option<Task<()>>,
}

impl EventEmitter<Wrote> for Discussion {}

struct Threads {
    me: Me,
    threads: Vec<DocumentThread>,
}

fn read(client: &Client, document: &str, me: Option<Me>) -> Result<Threads, Error> {
    let me = match me {
        Some(me) => me,
        None => client.me()?,
    };
    Ok(Threads {
        me,
        threads: client.document_threads(document)?,
    })
}

fn comments(threads: Option<&Vec<DocumentThread>>) -> impl Iterator<Item = &DocumentComment> {
    threads
        .into_iter()
        .flatten()
        .flat_map(DocumentThread::comments)
}

// qual:allow(coupling, oi) reason: "A discussion reads and writes the client's comments in the background, for the account that opened it."
impl Discussion {
    pub(super) fn new(document: String) -> Self {
        Self {
            document,
            scope: AccountScope::now(),
            me: None,
            threads: None,
            changes: 0,
            error: None,
            drafts: HashMap::new(),
            sending: None,
            refused: None,
            served: false,
            read: None,
            write: None,
        }
    }

    /// Whether there is anything to show: no service without comments leaves a
    /// trace, and nothing shows before the first answer has said which it is.
    pub(super) fn shows(&self) -> bool {
        self.served && (self.threads.is_some() || self.error.is_some())
    }

    /// Comments that are still there.
    pub(super) fn count(&self) -> usize {
        self.comments()
            .filter(|comment| comment.deleted_at.is_none())
            .count()
    }

    pub(super) fn comments(&self) -> impl Iterator<Item = &DocumentComment> {
        comments(self.threads.as_deref())
    }

    pub(super) fn find(&self, id: &str) -> Option<&DocumentComment> {
        self.comments().find(|comment| comment.id == id)
    }

    /// Whether closing the app now would lose something the person typed.
    pub(super) fn unsent(&self) -> bool {
        self.sending.is_some() || self.drafts.values().any(Draft::unsent)
    }

    /// Reads the threads again, in place of a read that is running. What shows
    /// stays until the reply, unless what the person may see has changed.
    pub(super) fn read(&mut self, cx: &mut Context<Self>) {
        let scope = AccountScope::now();
        if self.scope != scope {
            self.scope = scope;
            self.me = None;
            self.served = false;
            self.forget_threads();
        }
        let (document, me) = (self.document.clone(), self.me.clone());
        let pending = cx.background_spawn(async move {
            scope.run(|client| {
                if client.supports_document_comments()? {
                    Ok::<_, Error>(read(client, &document, me))
                } else {
                    Ok(Err(Error::Unsupported))
                }
            })
        });
        self.read = Some(cx.spawn(async move |this, cx| {
            let result = pending.await;
            _ = this.update(cx, |this, cx| {
                this.read = None;
                if scope.is_current() {
                    if result.is_ok() {
                        this.served = true;
                    }
                    this.finish_read(result.unwrap_or_else(Err));
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn forget_threads(&mut self) {
        self.threads = None;
        self.error = None;
        self.changes += 1;
    }

    /// A passing fault keeps what shows. A refusal removes it, but never what
    /// the person typed.
    fn finish_read(&mut self, result: Result<Threads, Error>) {
        match result {
            Ok(Threads { me, threads }) => {
                self.served = true;
                self.me = Some(me);
                self.error = None;
                self.threads = Some(Arc::new(threads));
                self.changes += 1;
                self.go_over_current();
            }
            Err(Error::Unsupported) => {
                self.served = false;
                self.forget_threads();
            }
            Err(error) => {
                if !transient_read(error) {
                    self.forget_threads();
                }
                self.error = Some(error.to_string());
            }
        }
    }

    /// An edit that was refused goes over the version the person now sees. A
    /// refusal does not say whether the comment changed or, for one, the
    /// document was archived; the version does.
    fn go_over_current(&mut self) {
        for (slot, draft) in &mut self.drafts {
            let refused = std::mem::take(&mut draft.refused);
            let Slot::Edit(id) = slot else { continue };
            let current = comments(self.threads.as_deref()).find(|comment| comment.id == *id);
            if let Some(current) =
                current.filter(|current| refused && current.version > draft.version)
            {
                draft.version = current.version;
                self.refused = Some((Place::Form(slot.clone()), CHANGED.to_owned()));
            }
        }
    }

    /// Takes a comment as the service now has it, unless what shows is newer.
    pub(super) fn apply(&mut self, saved: DocumentComment) {
        let Some(threads) = &mut self.threads else {
            return;
        };
        let threads = Arc::make_mut(threads);
        self.changes += 1;
        let known = threads
            .iter_mut()
            .flat_map(|thread| std::iter::once(&mut thread.root).chain(&mut thread.replies))
            .find(|comment| comment.id == saved.id);
        if let Some(known) = known {
            if known.version <= saved.version {
                *known = saved;
            }
            return;
        }
        match &saved.parent_comment_id {
            None => threads.push(DocumentThread::new(saved, Vec::new())),
            Some(root) => {
                if let Some(thread) = threads.iter_mut().find(|thread| thread.root.id == *root) {
                    thread.replies.push(saved);
                }
            }
        }
    }
}
