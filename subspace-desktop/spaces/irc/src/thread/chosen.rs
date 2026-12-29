//! The thread chosen in each conversation, kept for the session: it
//! survives switching the inspector's tabs and switching conversations, and
//! goes once its root is no longer held. Each is rebuilt only when its
//! buffer's held lines changed, judged by a cheap fingerprint, so a sync
//! that changes nothing in a thread's buffer reads none of its lines.

use std::collections::HashMap;
use std::rc::Rc;

use gpui_kit::ScrollHandle;
use gpui_kit::base::TextSelectionScopeId;
use subspace_client_irc::BufferKey;

use super::model::{Thread, build};
use crate::state::{Buffer, IrcState};

/// The chosen thread of each conversation that has one.
#[derive(Default)]
pub(crate) struct Threads {
    chosen: HashMap<BufferKey, Chosen>,
}

/// One conversation's chosen thread.
struct Chosen {
    /// The root message's ID.
    root: String,
    pinned: bool,
    status_expanded: bool,
    /// The thread as last built.
    shown: Option<Rc<Thread>>,
    /// The buffer as it was when the thread was last built.
    seen: Option<Fingerprint>,
    shown_limit: usize,
    scroll: ScrollHandle,
    selection: TextSelectionScopeId,
}

/// What changes whenever a held line arrives, goes, folds or unfolds, or a
/// request ends: enough to tell that a thread must be built again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Fingerprint {
    len: usize,
    first: Option<i64>,
    last: Option<i64>,
    last_echo: Option<i64>,
    folded: usize,
    ended: bool,
}

impl Fingerprint {
    fn of(held: &Buffer, root: &str) -> Self {
        Self {
            len: held.entries.len(),
            first: held.entries.front().map(|entry| entry.seq),
            last: held.entries.back().map(|entry| entry.seq),
            last_echo: held.sent_echoes.latest,
            folded: held.folded.len(),
            ended: held.requests.ending(root).is_some(),
        }
    }
}

impl Threads {
    /// Chooses message `root` as `buffer`'s thread; built at the next
    /// [`Self::refresh`].
    pub(crate) fn choose(&mut self, buffer: &BufferKey, root: String) {
        if self
            .chosen
            .get(buffer)
            .is_some_and(|chosen| chosen.root == root)
        {
            return;
        }
        self.chosen.insert(
            buffer.clone(),
            Chosen {
                root,
                pinned: false,
                status_expanded: false,
                shown: None,
                seen: None,
                shown_limit: super::MAX_REPLIES,
                scroll: ScrollHandle::new(),
                selection: TextSelectionScopeId::pane(),
            },
        );
    }

    pub(crate) fn status_expanded(&self, buffer: &BufferKey) -> bool {
        self.chosen
            .get(buffer)
            .is_some_and(|chosen| chosen.status_expanded)
    }

    pub(crate) fn toggle_status(&mut self, buffer: &BufferKey) {
        if let Some(chosen) = self.chosen.get_mut(buffer) {
            chosen.status_expanded = !chosen.status_expanded;
        }
    }

    pub(crate) fn set_pinned(&mut self, buffer: &BufferKey, pinned: bool) {
        if let Some(chosen) = self.chosen.get_mut(buffer) {
            chosen.pinned = pinned;
        }
    }

    pub(crate) fn is_pinned(&self, buffer: &BufferKey) -> bool {
        self.chosen.get(buffer).is_some_and(|chosen| chosen.pinned)
    }

    /// The root message ID of `buffer`'s chosen thread.
    #[cfg(test)]
    pub(crate) fn chosen(&self, buffer: &BufferKey) -> Option<&str> {
        self.chosen.get(buffer).map(|chosen| chosen.root.as_str())
    }

    /// `buffer`'s chosen thread as last built.
    pub(crate) fn shown(&self, buffer: &BufferKey) -> Option<Rc<Thread>> {
        self.chosen.get(buffer)?.shown.clone()
    }

    pub(crate) fn scroll(&self, buffer: &BufferKey) -> Option<&ScrollHandle> {
        self.chosen.get(buffer).map(|chosen| &chosen.scroll)
    }

    pub(crate) fn selection_scope(&self, buffer: &BufferKey) -> Option<TextSelectionScopeId> {
        self.chosen.get(buffer).map(|chosen| chosen.selection)
    }

    pub(crate) fn visible_replies(&self, buffer: &BufferKey) -> usize {
        self.chosen
            .get(buffer)
            .map_or(super::MAX_REPLIES, |chosen| chosen.shown_limit)
    }

    pub(crate) fn show_earlier(&mut self, buffer: &BufferKey) {
        if let Some(chosen) = self.chosen.get_mut(buffer) {
            chosen.shown_limit = chosen.shown_limit.saturating_add(super::MAX_REPLIES);
        }
    }

    /// Builds each chosen thread whose buffer changed, and forgets those
    /// whose root is no longer held. Returns the forgotten ones, by buffer
    /// and root.
    pub(crate) fn refresh(&mut self, state: &IrcState) -> Vec<(BufferKey, String)> {
        let mut gone = Vec::new();
        self.chosen.retain(|buffer, chosen| {
            let kept = state
                .buffer(buffer)
                .is_some_and(|held| chosen.update(buffer, held));
            if !kept {
                gone.push((buffer.clone(), chosen.root.clone()));
            }
            kept
        });
        gone
    }
}

impl Chosen {
    /// Builds the thread again when `held` changed. False when its root is
    /// no longer held.
    fn update(&mut self, buffer: &BufferKey, held: &Buffer) -> bool {
        let now = Fingerprint::of(held, &self.root);
        if self.seen == Some(now) {
            return self.shown.is_some();
        }
        let before = self.seen.replace(now);
        let shown = build(buffer, held, &self.root);
        if let (Some(previous), Some(thread)) = (before, &shown)
            && now.last_echo > previous.last_echo
            && thread
                .replies
                .iter()
                .any(|entry| held.sent_echoes.after(entry.seq, previous.last_echo))
        {
            // GPUI resolves the tail after the reply's height is laid out.
            self.scroll.scroll_to_bottom();
        }
        self.shown = shown.map(Rc::new);
        self.shown.is_some()
    }
}
