use gpui_kit::FocusHandle;

use crate::Issues;

pub(super) struct RemovalFocus {
    next_entries: Vec<String>,
    next_images: Vec<String>,
    entry: String,
}

impl RemovalFocus {
    pub(super) fn capture(board: &Issues, id: &str, image: Option<&str>) -> Self {
        let rows = board.issue_evidence_rows().unwrap_or_default();
        let mut after = rows.iter().skip_while(|row| row.data.id != id);
        let next_images = after
            .next()
            .zip(image)
            .map_or_else(Vec::new, |(row, image)| {
                row.data
                    .media
                    .iter()
                    .skip_while(|media| media.id != image)
                    .skip(1)
                    .map(|media| media.id.clone())
                    .collect()
            });
        Self {
            next_entries: after.map(|row| row.data.id.clone()).collect(),
            next_images,
            entry: id.into(),
        }
    }

    pub(super) fn resolve(self, board: &Issues) -> FocusHandle {
        if board.can_open_issue_evidence_dialog() {
            if let Some(row) = board
                .issue_evidence_entry(&self.entry)
                .filter(|row| board.can_edit_issue_evidence(row))
                && let Some(focus) = self
                    .next_images
                    .iter()
                    .find_map(|id| row.image_actions.get(id))
            {
                return focus.clone();
            }
            if let Some(row) = self
                .next_entries
                .iter()
                .filter_map(|id| board.issue_evidence_entry(id))
                .find(|row| board.can_edit_issue_evidence(row))
            {
                return row.edit_focus.clone();
            }
            if board.can_add_issue_evidence() {
                return board.issue_evidence.writes.add_focus.clone();
            }
        }
        board.issue_evidence.focus.clone()
    }
}
