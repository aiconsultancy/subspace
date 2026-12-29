//! Reading one viewport row's cells from libghostty's cell iterator.

use libghostty_vt::render::{CellIteration, CellIterator, RowIteration, RowSelection};

use crate::error::{SessionError, emulator_error};
use crate::frame::{CellFacts, FrameDefaults, RowCell, look_from};
use crate::palette::to_hsla;

/// Read one row's cells, resolving each cell's colours and attributes.
pub(super) fn read_cells_with_selection(
    cells: &mut CellIterator<'static>,
    row: &RowIteration<'static, '_>,
    selection: Option<RowSelection>,
    defaults: &FrameDefaults,
) -> Result<Vec<RowCell>, SessionError> {
    let mut iteration = cells.update(row).map_err(emulator_error)?;
    let mut read = Vec::new();
    let mut text = String::new();
    while let Some(cell) = iteration.next() {
        let column = read.len();
        read.push(read_cell(
            cell,
            defaults,
            selected(selection, column),
            &mut text,
        )?);
    }
    Ok(read)
}

/// Whether a column is inside the row's selected range, which libghostty
/// reports with both ends included.
pub(super) fn selected(selection: Option<RowSelection>, column: usize) -> bool {
    selection.is_some_and(|range| {
        usize::from(range.start_x) <= column && column <= usize::from(range.end_x)
    })
}

/// One cell: its grapheme cluster and the look its colours and style produce.
fn read_cell(
    cell: &CellIteration<'static, '_>,
    defaults: &FrameDefaults,
    selected: bool,
    text: &mut String,
) -> Result<RowCell, SessionError> {
    let facts = cell_facts(cell)?;
    read_text(cell, text)?;
    Ok(RowCell {
        text: text.clone(),
        look: look_from(&facts, defaults, selected),
    })
}

/// What the emulator reports for one cell.
fn cell_facts(cell: &CellIteration<'static, '_>) -> Result<CellFacts, SessionError> {
    Ok(CellFacts {
        foreground: cell.fg_color().map_err(emulator_error)?.map(to_hsla),
        background: cell.bg_color().map_err(emulator_error)?.map(to_hsla),
        style: cell_style(cell)?,
    })
}

/// A cell's style, and the default style for a cell with no styling of its
/// own, which saves the style lookup on most cells.
fn cell_style(
    cell: &CellIteration<'static, '_>,
) -> Result<libghostty_vt::style::Style, SessionError> {
    if !cell.has_styling().map_err(emulator_error)? {
        return Ok(libghostty_vt::style::Style::default());
    }
    cell.style().map_err(emulator_error)
}

/// A cell's whole grapheme cluster, and nothing for a cell with no text: a
/// blank, or the spacer that follows a double-width character (REQ-13).
fn read_text(cell: &CellIteration<'static, '_>, text: &mut String) -> Result<(), SessionError> {
    if cell.graphemes_len().map_err(emulator_error)? == 0 {
        text.clear();
        return Ok(());
    }
    cell.graphemes_utf8(text).map_err(emulator_error)
}
