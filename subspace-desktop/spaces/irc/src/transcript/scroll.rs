//! Stable row identities turned into native virtual-list splices, so new
//! lines and prepended history keep the reader's place.

use std::collections::VecDeque;
use std::ops::{Range, RangeInclusive};

use gpui_kit::base::TextSelectionScopeId;
use gpui_kit::component::message_scroller::MessageScrollerState;
use gpui_kit::{App, AppContext as _, Entity};
use subspace_client_irc::BufferKey;

use crate::hub::Hub;
use crate::lines::{self, Item};
use crate::state::{Buffer, Entry};
use crate::view::HISTORY_PAGE;

/// One scroller row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Row {
    /// The control that asks for older history.
    History,
    /// The start of the unread messages, anchored to the first message.
    UnreadDivider(i64),
    /// An entry point for replies whose original message is older than the transcript.
    EarlierThread(usize),
    Item(Item),
}

/// One conversation's scroller: its rows, their identities and the native
/// virtual list's state, which keeps the reader's place.
pub(crate) struct Scroller {
    pub state: Entity<MessageScrollerState>,
    pub selection: TextSelectionScopeId,
    rows: Vec<Row>,
    ids: Vec<String>,
    selection_offset: u64,
    last_echo: Option<i64>,
}

impl Scroller {
    pub fn new(cx: &mut App) -> Self {
        Self {
            state: cx.new(|cx| MessageScrollerState::new(0, cx)),
            selection: TextSelectionScopeId::pane(),
            rows: Vec::new(),
            ids: Vec::new(),
            selection_offset: 0,
            last_echo: None,
        }
    }

    pub fn rows(&self) -> &[Row] {
        &self.rows
    }

    pub fn row(&self, index: usize) -> Option<Row> {
        self.rows.get(index).copied()
    }

    pub fn selection_order(&self, index: usize) -> u64 {
        self.selection_offset + index as u64
    }

    /// The selected orders that still have a row in the transcript.
    pub fn selection_rows(
        &self,
        range: RangeInclusive<u64>,
    ) -> impl Iterator<Item = (u64, Row)> + '_ {
        let start = range.start().saturating_sub(self.selection_offset);
        let end = range.end().saturating_sub(self.selection_offset);
        let overlaps = *range.end() >= self.selection_offset;
        self.rows
            .iter()
            .copied()
            .enumerate()
            .skip(start as usize)
            .take_while(move |(index, _)| overlaps && *index as u64 <= end)
            .map(|(index, row)| (self.selection_order(index), row))
    }

    /// Advance the watermark, then check whether a new echo is in this view.
    pub fn sent_echo(&mut self, held: Option<&Buffer>) -> bool {
        let newest = held.and_then(|held| held.sent_echoes.latest);
        let previous = std::mem::replace(&mut self.last_echo, newest);
        newest > previous && held.is_some_and(|held| self.has_sent_after(held, previous))
    }

    /// An outgoing line newly visible in this transcript, including an IRC
    /// server echo or the client's fallback echo.
    fn has_sent_after(&self, held: &Buffer, previous: Option<i64>) -> bool {
        self.rows
            .iter()
            .rev()
            .filter_map(|row| match row {
                Row::Item(Item::Message { at, .. }) => held.entries.get(*at),
                _ => None,
            })
            .any(|entry| held.sent_echoes.after(entry.seq, previous))
    }

    /// Metadata can change a surviving row's height without replacing it.
    pub fn remeasure(&self, indices: &[usize], cx: &mut App) {
        self.state.update(cx, |state, cx| {
            for index in indices {
                _ = state.remeasure_items(*index..*index + 1, cx);
            }
        });
    }

    /// Shows `rows` from the latest one.
    pub fn reset(&mut self, rows: Vec<Row>, ids: Vec<String>, cx: &mut App) {
        self.selection = TextSelectionScopeId::pane();
        self.selection_offset = 0;
        self.ids = ids;
        self.rows = rows;
        let count = self.rows.len();
        self.state.update(cx, |state, cx| {
            state.reset(count, cx);
            state.scroll_to_end(cx);
        });
    }

    /// Applies new rows as one splice.
    pub fn replace(&mut self, rows: Vec<Row>, ids: Vec<String>, cx: &mut App) {
        let change = change(&self.ids, &ids);
        if let Some((range, _)) = &change
            && range.start < self.ids.len()
            && !extends_membership(&self.rows, &rows, range.start)
        {
            if let Some(trimmed) = head_trim(&self.rows, &self.ids, &ids, range.start) {
                self.selection_offset += trimmed as u64;
            } else {
                // Older history and interior edits can move selected rows
                // out of order. Start a new selection scope in that case.
                self.selection = TextSelectionScopeId::pane();
                self.selection_offset = 0;
            }
        }
        self.ids = ids;
        self.rows = rows;
        if let Some((range, count)) = change {
            self.state
                .update(cx, |state, cx| _ = state.splice(range, count, cx));
        }
    }
}

/// A live presence event can extend the last summary in place.
fn extends_membership(old: &[Row], new: &[Row], start: usize) -> bool {
    if start + 1 != old.len() {
        return false;
    }
    matches!(
        (old.last(), new.get(start)),
        (
            Some(Row::Item(Item::Membership { first: before, last: old_last })),
            Some(Row::Item(Item::Membership { first: after, last: new_last })),
        ) if before == after && new_last > old_last
    )
}

/// How many rows a capped transcript dropped before appending new lines.
fn head_trim(rows: &[Row], old: &[String], new: &[String], start: usize) -> Option<usize> {
    let selectable = |row: &Row| {
        matches!(
            row,
            Row::Item(Item::Message { .. } | Item::Line(_) | Item::Membership { .. })
        )
    };
    if rows[..start].iter().any(selectable) {
        return None;
    }
    let head = new.get(start)?;
    let removed = old[start..].iter().position(|id| id == head)?;
    let surviving = &old[start + removed..];
    (removed > 0 && new[start..].starts_with(surviving)).then_some(removed)
}

/// The stable identity of each row.
pub(crate) fn identities(rows: &[Row], entries: &VecDeque<Entry>) -> Vec<String> {
    rows.iter()
        .map(|row| match row {
            Row::History => "history".to_owned(),
            Row::UnreadDivider(seq) => format!("unread:{seq}"),
            Row::EarlierThread(at) => format!("earlier-thread:{}", entries[*at].seq),
            Row::Item(item) => lines::item_id(*item, entries),
        })
        .collect()
}

/// The scroller row that shows the entry at index `at`.
pub(crate) fn row_of(rows: &[Row], at: usize) -> Option<usize> {
    rows.iter().position(|row| match row {
        Row::Item(Item::Message { at: shown, .. } | Item::Line(shown)) => *shown == at,
        Row::EarlierThread(shown) => *shown == at,
        Row::Item(Item::Membership { first, last }) => (*first..=*last).contains(&at),
        Row::Item(Item::Day(_)) | Row::History | Row::UnreadDivider(_) => false,
    })
}

/// The one splice that turns `old` into `new`: everything between their
/// common start and common end. `None` when nothing changed.
pub(crate) fn change(old: &[String], new: &[String]) -> Option<(Range<usize>, usize)> {
    let prefix = old
        .iter()
        .zip(new)
        .take_while(|(left, right)| left == right)
        .count();
    let room = old.len().min(new.len()) - prefix;
    let suffix = old
        .iter()
        .rev()
        .zip(new.iter().rev())
        .take(room)
        .take_while(|(left, right)| left == right)
        .count();
    let removed = prefix..old.len() - suffix;
    let added = new.len() - prefix - suffix;
    (!removed.is_empty() || added > 0).then_some((removed, added))
}

/// Asks for the page of history before the oldest line held.
pub(crate) fn load_older(hub: &Entity<Hub>, buffer: &BufferKey, cx: &mut App) {
    hub.update(cx, |hub, cx| {
        if let Some(command) = hub.state.older_history(buffer, HISTORY_PAGE) {
            hub.send(command);
            cx.notify();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{Row, change, extends_membership, head_trim, row_of};
    use crate::lines::Item;

    #[test]
    fn an_entry_is_found_in_its_message_line_or_membership_row() {
        let rows = [
            Row::History,
            Row::Item(Item::Day(chrono::NaiveDate::default())),
            Row::Item(Item::Message {
                at: 0,
                continues: false,
            }),
            Row::Item(Item::Membership { first: 1, last: 3 }),
            Row::Item(Item::Line(4)),
        ];
        assert_eq!(row_of(&rows, 0), Some(2));
        assert_eq!(row_of(&rows, 2), Some(3));
        assert_eq!(row_of(&rows, 4), Some(4));
        assert_eq!(row_of(&rows, 5), None);
    }

    fn ids(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn appended_lines_and_prepended_history_are_single_splices() {
        let old = ids(&["history", "day:1", "line:1", "line:2"]);
        assert_eq!(
            change(
                &old,
                &ids(&["history", "day:1", "line:1", "line:2", "line:3"])
            ),
            Some((4..4, 1))
        );
        assert_eq!(
            change(
                &old,
                &ids(&["history", "day:0", "line:-1", "day:1", "line:1", "line:2"])
            ),
            Some((1..1, 2))
        );
        assert_eq!(change(&old, &old), None);
    }

    #[test]
    fn head_trim_keeps_the_order_of_surviving_messages() {
        let rows = [
            Row::History,
            Row::Item(Item::Line(0)),
            Row::Item(Item::Line(1)),
        ];
        let old = ids(&["history", "line:1", "line:2"]);
        let next = ids(&["history", "line:2", "line:3"]);
        assert_eq!(head_trim(&rows, &old, &next, 1), Some(1));
        assert_eq!(head_trim(&rows, &old, &next, 2), None);
        assert_eq!(
            head_trim(
                &rows,
                &old,
                &ids(&["history", "line:0", "line:1", "line:2"]),
                1
            ),
            None
        );
    }

    #[test]
    fn growth_of_the_last_membership_row_preserves_selection_order() {
        let old = [
            Row::History,
            Row::Item(Item::Membership { first: 1, last: 2 }),
        ];
        let new = [
            Row::History,
            Row::Item(Item::Membership { first: 1, last: 3 }),
        ];
        assert!(extends_membership(&old, &new, 1));
        assert!(!extends_membership(&old, &new, 0));
    }

    #[test]
    fn a_grown_membership_run_replaces_only_its_row() {
        let old = ids(&["day:1", "line:1", "members:2:2"]);
        let new = ids(&["day:1", "line:1", "members:2:3"]);
        assert_eq!(change(&old, &new), Some((2..3, 1)));
        let complete = ids(&["day:1", "line:1", "members:2:2"]);
        assert_eq!(
            change(
                &ids(&["history", "day:1", "line:1", "members:2:2"]),
                &complete
            ),
            Some((0..1, 0))
        );
    }
}
