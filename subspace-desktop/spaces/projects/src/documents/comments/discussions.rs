//! The discussions of the app's documents, one for each, and the live updates
//! that say when one changed. A discussion lives as long as a window shows it,
//! or while it holds text that is not sent.

use std::collections::HashMap;

use gpui_kit::{App, AppContext as _, Context, Entity, Global, SharedString, Task, WeakEntity};
use subspace_api_client::{Error, documents::DocumentUpdate, signed_in_generation};

use super::discussion::{Discussion, Wrote};
use crate::requests::AccountScope;

pub(super) struct Shared(Entity<Discussions>);

impl Global for Shared {}

pub(crate) struct Discussions {
    pub(super) account: Option<u64>,
    known: HashMap<String, WeakEntity<Discussion>>,
    /// Those with text that is not sent, or a write under way.
    unsent: HashMap<String, Entity<Discussion>>,
    /// Whether the service has document comments, once an answer has said.
    served: bool,
    updates: Option<Task<()>>,
}

/// What quitting would lose.
pub(crate) fn quit_warning(cx: &App) -> Option<SharedString> {
    let shared = cx.try_global::<Shared>()?.0.read(cx);
    let unsent = shared.account == signed_in_generation() && !shared.unsent.is_empty();
    unsent.then(|| "Unsent or unconfirmed document comment drafts will be discarded.".into())
}

/// Drops what another account read and typed.
pub(crate) fn forget_other_accounts(cx: &mut App) {
    if let Some(Shared(discussions)) = cx.try_global() {
        let discussions = discussions.clone();
        discussions.update(cx, |discussions, _| discussions.follow_account());
    }
}

// qual:allow(coupling, oi) reason: "The app's discussions follow the client's account and its live document updates."
impl Discussions {
    pub(crate) fn shared(cx: &mut App) -> Entity<Self> {
        if let Some(shared) = cx.try_global::<Shared>() {
            return shared.0.clone();
        }
        let discussions = cx.new(|_| Self {
            account: signed_in_generation(),
            known: HashMap::new(),
            unsent: HashMap::new(),
            served: false,
            updates: None,
        });
        cx.set_global(Shared(discussions.clone()));
        discussions
    }

    fn follow_account(&mut self) {
        let account = signed_in_generation();
        if self.account != account {
            self.account = account;
            self.known.clear();
            self.unsent.clear();
            self.served = false;
            self.updates = None;
        }
    }

    pub(super) fn open(&mut self, document: &str, cx: &mut Context<Self>) -> Entity<Discussion> {
        self.follow_account();
        let known = self.known.get(document).and_then(WeakEntity::upgrade);
        if let Some(discussion) = known {
            return discussion;
        }
        let discussion = cx.new(|_| Discussion::new(document.to_owned()));
        cx.observe(&discussion, Self::keep_unsent).detach();
        self.known
            .insert(document.to_owned(), discussion.downgrade());
        discussion
    }

    /// Whether the service is known to have document comments, so that the tab
    /// of a document that is still being read can say that it has them.
    pub(super) fn served(cx: &App) -> bool {
        cx.try_global::<Shared>().is_some_and(|shared| {
            let shared = shared.0.read(cx);
            shared.served && shared.account == signed_in_generation()
        })
    }

    fn keep_unsent(&mut self, discussion: Entity<Discussion>, cx: &mut Context<Self>) {
        let current = discussion.read(cx);
        let id = current.document.clone();
        if self.known.get(&id).is_none_or(|known| *known != discussion) {
            return;
        }
        if current.threads.is_some() {
            self.served = true;
        }
        if current.unsent() {
            self.unsent.insert(id, discussion);
        } else {
            self.unsent.remove(&id);
        }
    }

    /// Follows the comments that change elsewhere, unless it does. `project` is
    /// any that the person may read. A stream that ended starts again with the
    /// next read of a document.
    pub(super) fn follow_updates(&mut self, project: &str, cx: &mut Context<Self>) {
        if self.updates.is_some() {
            return;
        }
        let (scope, project) = (AccountScope::now(), project.to_owned());
        let opening = cx.background_spawn(async move {
            scope.run(|client| client.follow_document_updates(&project))
        });
        self.updates = Some(cx.spawn(async move |this, cx| {
            let opened: Result<_, Error> = opening.await;
            if let Ok(Some(mut updates)) = opened {
                while let Some(update) = updates.next().await {
                    let shown = this.update(cx, |this, cx| this.apply(&update, cx));
                    if !shown.unwrap_or(false) {
                        break;
                    }
                }
            }
            _ = this.update(cx, |this, _| this.updates = None);
        }));
    }

    /// Reads again what `update` says has changed. Returns whether a window
    /// still shows a discussion to follow.
    pub(super) fn apply(&mut self, update: &DocumentUpdate, cx: &mut Context<Self>) -> bool {
        self.known.retain(|_, known| known.upgrade().is_some());
        for (id, known) in &self.known {
            if let DocumentUpdate::Changed(hint) = update
                && hint.document_id == *id
                && hint.touches_document_and_pages()
            {
                _ = known.update(cx, |_, cx| cx.emit(Wrote));
                continue;
            }
            let changed = match update {
                DocumentUpdate::Changed(hint) => hint.document_id == *id && hint.touches_comments(),
                DocumentUpdate::Resumed | DocumentUpdate::AccessChanged => true,
            };
            if changed {
                let comment = match update {
                    DocumentUpdate::Changed(hint) => hint.comment_id.as_deref(),
                    _ => None,
                };
                _ = known.update(cx, |discussion, cx| discussion.changed(comment, cx));
            }
        }
        !self.known.is_empty()
    }
}
