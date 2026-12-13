//! Which notifications are selected. A click selects one row; Command-click,
//! the check box and `x` add rows to a selection or take them out; Shift
//! selects a run of rows from the last one chosen; the arrow keys move a
//! single selection, or with Shift extend the run.

/// The selected rows, by notification id.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Selection {
    /// The row last chosen: the one the inspector shows alone, and where
    /// the keys move from.
    focus: Option<String>,
    /// Where a Shift run starts.
    anchor: Option<String>,
    /// The rows chosen one by one or in a run; empty for a single selection.
    checked: Vec<String>,
}

impl Selection {
    pub fn focus(&self) -> Option<&str> {
        self.focus.as_deref()
    }

    /// Whether rows are being chosen one by one, so every row shows its
    /// check box.
    pub fn checking(&self) -> bool {
        !self.checked.is_empty()
    }

    pub fn contains(&self, id: &str) -> bool {
        if self.checking() {
            self.checked.iter().any(|checked| checked == id)
        } else {
            self.focus.as_deref() == Some(id)
        }
    }

    /// The selected ids, in the order of `order`.
    pub fn chosen<'a>(&self, order: &'a [String]) -> Vec<&'a str> {
        order
            .iter()
            .filter(|id| self.contains(id))
            .map(String::as_str)
            .collect()
    }

    pub fn is_empty(&self) -> bool {
        self.focus.is_none() && self.checked.is_empty()
    }

    /// Selects `id` alone.
    pub fn select(&mut self, id: &str) {
        self.focus = Some(id.to_owned());
        self.anchor = Some(id.to_owned());
        self.checked.clear();
    }

    /// Adds `id` to the selection or takes it out. A single selection
    /// becomes the first row of the new one, so the single row's own check
    /// box keeps it; taking out the last row selects nothing.
    pub fn toggle(&mut self, id: &str) {
        let first = self.checked.is_empty();
        if first {
            self.checked.extend(self.focus.take());
        }
        match self.checked.iter().position(|checked| checked == id) {
            Some(_) if first => {}
            Some(index) => {
                self.checked.remove(index);
            }
            None => self.checked.push(id.to_owned()),
        }
        self.anchor = Some(id.to_owned());
        self.focus = (!self.checked.is_empty()).then(|| id.to_owned());
    }

    /// Selects the run of rows in `order` from the anchor to `id`.
    pub fn extend(&mut self, id: &str, order: &[String]) {
        let anchor = self.anchor.clone().unwrap_or_else(|| id.to_owned());
        let ends = [anchor.as_str(), id].map(|end| order.iter().position(|row| row == end));
        let [Some(start), Some(end)] = ends else {
            return self.select(id);
        };
        self.checked = order[start.min(end)..=start.max(end)].to_vec();
        self.anchor = Some(anchor);
        self.focus = Some(id.to_owned());
    }

    /// Moves to the next row, or the previous one; the first or last when
    /// nothing is selected. A single selection moves with it; while rows
    /// are chosen one by one, only the focus moves, for `x` to add the row.
    /// Returns the row now focused.
    pub fn step(&mut self, forward: bool, order: &[String]) -> Option<String> {
        let next = self.next(forward, order)?;
        if self.checking() {
            self.focus = Some(next.clone());
        } else {
            self.select(&next);
        }
        Some(next)
    }

    /// Extends the run to the next row, or the previous one.
    pub fn step_extend(&mut self, forward: bool, order: &[String]) {
        if let Some(next) = self.next(forward, order) {
            self.extend(&next, order);
        }
    }

    /// Esc: first the rows chosen one by one go, then the single selection.
    /// Returns whether anything was selected.
    pub fn escape(&mut self) -> bool {
        if self.checked.is_empty() {
            return self.focus.take().is_some();
        }
        self.checked.clear();
        self.focus = None;
        true
    }

    /// Forgets rows that are no longer listed.
    pub fn retain(&mut self, order: &[String]) {
        let listed = |id: &String| order.contains(id);
        self.checked.retain(listed);
        if self.focus.as_ref().is_some_and(|id| !listed(id)) {
            self.focus = None;
        }
        if self.anchor.as_ref().is_some_and(|id| !listed(id)) {
            self.anchor = None;
        }
    }

    pub fn clear(&mut self) {
        self.focus = None;
        self.anchor = None;
        self.checked.clear();
    }

    fn next(&self, forward: bool, order: &[String]) -> Option<String> {
        let from = self.focus.as_ref().or(self.anchor.as_ref());
        let index = from.and_then(|id| order.iter().position(|row| row == id));
        let next = match (index, forward) {
            (None, true) => Some(0),
            (None, false) => order.len().checked_sub(1),
            (Some(index), true) => Some((index + 1).min(order.len().saturating_sub(1))),
            (Some(index), false) => Some(index.saturating_sub(1)),
        };
        next.and_then(|index| order.get(index)).cloned()
    }
}
