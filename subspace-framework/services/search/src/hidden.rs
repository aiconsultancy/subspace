//! Records a board hides for a while without deleting them: from every
//! search, while candidates are selected and again before a result shows,
//! from related items, and from reading a result by its citation. Only the
//! board's own record pages ([`Service::records`]) still return them.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use crate::{Document, Scope, Service, storage_error};

#[derive(Clone, Default)]
pub(crate) struct Rules {
    pub(crate) hidden: BTreeMap<String, crate::service::Hidden>,
    active: Option<BTreeSet<String>>,
    pub(crate) version: u64,
}

impl Rules {
    pub(crate) fn includes(&self, board: &str) -> bool {
        self.active
            .as_ref()
            .is_none_or(|active| active.contains(board))
    }
}

// qual:allow(coupling, oi) reason: "Hiding records is one concern of the service, kept apart from its stores and writes in service.rs."
impl Service {
    /// Hides `board`'s documents for which `hidden` answers true from every
    /// search, related lookup and citation read, asked again each time and
    /// by [`Self::shows`], as for a board's records that belong to an
    /// account other than the one signed in. Nothing is deleted. A later
    /// call replaces the rule.
    // qual:api - apps set it for their boards; the Framework only asks it.
    pub fn set_hidden(
        &self,
        board: &str,
        hidden: impl Fn(&Document) -> bool + Send + Sync + 'static,
    ) -> Result<(), String> {
        self.set_hidden_scoped(board, move |_, document| hidden(document))
    }

    /// Asks the board's rule with its verified storage scope, including
    /// when a search result no longer carries its private payload.
    pub fn set_hidden_scoped(
        &self,
        board: &str,
        hidden: impl Fn(&Scope, &Document) -> bool + Send + Sync + 'static,
    ) -> Result<(), String> {
        let mut rules = self.inner.rules.write().map_err(storage_error)?;
        rules.hidden.insert(board.to_owned(), Arc::new(hidden));
        rules.version = rules.version.wrapping_add(1);
        Ok(())
    }

    /// Signals that a board's rule has changed what may be shown. Retained
    /// queries rerun and existing citation permits are checked afresh.
    // qual:api - called by product account bindings.
    pub fn visibility_changed(&self, board: &str) {
        let _ = self.revoke(board);
    }

    /// Limits desktop search to the currently enabled boards, keeping
    /// retained records and the person's cache policies for re-enabling.
    pub fn set_active_boards(&self, active: BTreeSet<String>) -> Result<(), String> {
        let mut rules = self.inner.rules.write().map_err(storage_error)?;
        let changed: Vec<String> = self
            .board_ids()
            .filter(|board| rules.includes(board) != active.contains(*board))
            .cloned()
            .collect();
        rules.active = Some(active);
        rules.version = rules.version.wrapping_add(1);
        for board in &changed {
            self.revoke(board)?;
        }
        Ok(())
    }

    /// Whether `hit` may be shown now, by its board's rule: a result kept
    /// from an earlier search is asked again before it is shown.
    pub fn shows(&self, hit: &crate::Hit) -> bool {
        self.inner
            .rules
            .read()
            .is_ok_and(|rules| !hides(&rules, &hit.target.scope, &hit.document))
    }

    /// The rules as they are now, to ask without holding their lock.
    pub(crate) fn rules(&self) -> Result<Rules, String> {
        Ok(self.inner.rules.read().map_err(storage_error)?.clone())
    }
}

/// Whether `rules` hide `board`'s `document`.
pub(crate) fn hides(rules: &Rules, scope: &Scope, document: &Document) -> bool {
    !rules.includes(&scope.board)
        || rules
            .hidden
            .get(&scope.board)
            .is_some_and(|hidden| hidden(scope, document))
}
