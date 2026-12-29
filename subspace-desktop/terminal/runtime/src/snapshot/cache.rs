//! Cached viewport rows and selections reused across `Dirty::Partial` frames.

use libghostty_vt::render::RowSelection;

use crate::frame::{FrameDefaults, FrameRow};

/// Cached rows from the last snapshot so `Dirty::Partial` frames only re-read
/// dirty rows instead of every cell in the viewport.
#[derive(Default)]
pub(crate) struct RowCache {
    defaults: Option<FrameDefaults>,
    rows: Vec<FrameRow>,
    selections: Vec<Option<(u16, u16)>>,
    cursor_pos: Option<(u16, u16)>,
    cursor_text: String,
    #[cfg(test)]
    last_read_rows: usize,
}

impl RowCache {
    pub(crate) fn can_update_incrementally(
        &self,
        defaults: &FrameDefaults,
        viewport_rows: usize,
        full_rebuild: bool,
    ) -> bool {
        !full_rebuild
            && self.defaults == Some(*defaults)
            && self.rows.len() == viewport_rows
            && self.selections.len() == viewport_rows
    }

    pub(crate) fn initial_cursor_text(&self, cursor: Option<(u16, u16)>) -> String {
        if cursor == self.cursor_pos {
            self.cursor_text.clone()
        } else {
            String::new()
        }
    }

    pub(crate) fn row_needs_read(
        &self,
        index: u16,
        selection: Option<RowSelection>,
        row_dirty: bool,
        cursor: Option<(u16, u16)>,
    ) -> bool {
        let slot = usize::from(index);
        let key = selection_key(selection);
        let selection_changed = self.selections.get(slot) != Some(&key);
        let needs_cursor =
            cursor.is_some_and(|(_, cr)| cr == index) && (cursor != self.cursor_pos || row_dirty);
        row_dirty || selection_changed || needs_cursor
    }

    pub(crate) fn update_row(
        &mut self,
        index: u16,
        row: FrameRow,
        selection: Option<RowSelection>,
    ) {
        let slot = usize::from(index);
        if let Some(cached) = self.rows.get_mut(slot) {
            *cached = row;
        }
        if let Some(cached_sel) = self.selections.get_mut(slot) {
            *cached_sel = selection_key(selection);
        }
    }

    pub(crate) fn finish_incremental(
        &mut self,
        cursor: Option<(u16, u16)>,
        cursor_text: String,
        #[cfg(test)] read_count: usize,
    ) -> Vec<FrameRow> {
        #[cfg(test)]
        {
            self.last_read_rows = read_count;
        }
        self.cursor_pos = cursor;
        self.cursor_text = cursor_text;
        self.rows.clone()
    }

    pub(crate) fn store_full(
        &mut self,
        defaults: FrameDefaults,
        rows: Vec<FrameRow>,
        selections: Vec<Option<RowSelection>>,
        cursor: Option<(u16, u16)>,
        cursor_text: String,
    ) -> Vec<FrameRow> {
        #[cfg(test)]
        {
            self.last_read_rows = rows.len();
        }
        self.defaults = Some(defaults);
        self.rows = rows.clone();
        self.selections = selections.into_iter().map(selection_key).collect();
        self.cursor_pos = cursor;
        self.cursor_text = cursor_text;
        rows
    }

    #[cfg(test)]
    pub(crate) fn last_read_rows(&self) -> usize {
        self.last_read_rows
    }
}

fn selection_key(selection: Option<RowSelection>) -> Option<(u16, u16)> {
    selection.map(|range| (range.start_x, range.end_x))
}
