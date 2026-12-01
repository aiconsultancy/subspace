//! Matching identities and the variable-height list's measurement lifecycle.

use gpui_kit::{ListOffset, Pixels, SharedString};
use subspace_core::log::{self, Record};

use super::LogView;

/// What a row's measured height depends on, besides its record and the
/// list's width, which the list tracks itself.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct RowMetrics {
    pub(super) rem: Pixels,
    pub(super) mono_font: Pixels,
    pub(super) mono_family: SharedString,
    /// The level lane's width.
    pub(super) lane: Pixels,
    pub(super) pad_x: Pixels,
}

impl LogView {
    pub(super) fn append_records(&mut self, fresh: Vec<Record>) {
        self.records.extend(fresh);
        let overflow = self.records.len().saturating_sub(log::BUFFER_RECORDS);
        self.records.drain(..overflow);
        self.refresh_matching();
        self.scroll_to_end();
    }

    /// Recomputes the records the filters keep, and keeps the first visible
    /// one that survives at the same place in the list. A viewer at the
    /// tail stays there, so filtering never sends it back to the oldest
    /// record.
    pub(super) fn refresh_matching(&mut self) {
        let previous = self.list.logical_scroll_top();
        let at_tail = self.at_viewport_tail();
        // At the tail the end sentinel is not a record index, and subtracting
        // one would land past the final match.
        let anchor = if at_tail {
            None
        } else {
            previous
                .item_ix
                .checked_sub(1)
                .and_then(|ix| self.matching.get(ix))
                .copied()
        };
        self.matching = self.shown().iter().map(|record| record.seq).collect();
        self.list.reset(self.matching.len() + 1);
        if at_tail {
            self.list.scroll_to_end();
        } else {
            self.list
                .scroll_to(restored_offset(&self.matching, anchor, previous));
        }
    }

    /// Whether the viewport shows the list's last row: either the end
    /// sentinel is pending, or the last rendered row ends at or above the
    /// viewport's bottom. `ListState::is_scrolled_to_end` cannot answer while
    /// off-screen rows are still unmeasured, and the row's top alone would
    /// treat a partly visible tall row as the tail.
    fn at_viewport_tail(&self) -> bool {
        // With no records only the count row exists, which is no record tail.
        if self.matching.is_empty() {
            return false;
        }
        // The end is one item past the last: the count row plus one row per
        // match.
        let item_count = self.matching.len() + 1;
        if self.list.logical_scroll_top().item_ix >= item_count {
            return true;
        }
        let Some(last) = self.list.bounds_for_item(item_count - 1) else {
            return false;
        };
        last.bottom() <= self.list.viewport_bounds().bottom()
    }

    /// The record shown at a row, by its sequence number.
    pub(super) fn record_at(&self, row_ix: usize) -> Option<&Record> {
        let seq = self.matching.get(row_ix)?;
        let ix = self
            .records
            .binary_search_by_key(seq, |record| record.seq)
            .ok()?;
        self.records.get(ix)
    }

    /// Measured row heights go stale when the rem size, the monospace font,
    /// the level lane or the row padding changes, so the list measures
    /// every row again.
    pub(super) fn sync_row_metrics(&mut self, metrics: RowMetrics) {
        if self.row_metrics.as_ref() == Some(&metrics) {
            return;
        }
        if self.row_metrics.replace(metrics).is_some() {
            self.list.remeasure();
        }
    }
}

/// Row 0 is the record count, so record `ix` is list item `ix + 1`.
fn restored_offset(matching: &[u64], anchor: Option<u64>, previous: ListOffset) -> ListOffset {
    let Some(seq) = anchor.filter(|_| !matching.is_empty()) else {
        return ListOffset::default();
    };
    match matching.binary_search(&seq) {
        Ok(ix) => ListOffset {
            item_ix: ix + 1,
            offset_in_item: previous.offset_in_item,
        },
        Err(ix) => ListOffset {
            item_ix: ix.min(matching.len() - 1) + 1,
            offset_in_item: Pixels::ZERO,
        },
    }
}
