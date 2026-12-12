use subspace_framework::dashboard::{PaletteCommand, PaletteOption, SubList};

use super::{Entry, EvidenceNotice};
use crate::Issues;

// qual:allow(coupling, oi) reason: "Palette commands use the same permission checks and handlers as the Evidence section."
impl Issues {
    pub(crate) fn issue_evidence_commands(&self) -> Vec<PaletteCommand> {
        if self.issue_evidence_dialog_open() || self.media.is_open() {
            return Vec::new();
        }
        let mut commands = Vec::new();
        if self.can_add_issue_evidence() {
            let weak = self.weak.clone();
            commands.push(PaletteCommand::callback(
                "Add evidence",
                move |window, cx| {
                    _ = weak.update(cx, |this, cx| {
                        this.open_issue_evidence_editor(None, window, cx)
                    });
                },
            ));
        }
        if self.has_issue_evidence_section()
            && self.issue_view.issue_evidence.notice == EvidenceNotice::Failed
            && !self.evidence_pending()
        {
            let weak = self.weak.clone();
            commands.push(PaletteCommand::callback(
                "Retry loading evidence",
                move |_, cx| {
                    _ = weak.update(cx, |this, cx| this.retry_issue_evidence(cx));
                },
            ));
        }
        let rows: Vec<_> = self
            .issue_evidence_rows()
            .unwrap_or_default()
            .iter()
            .filter(|entry| self.can_edit_issue_evidence(entry))
            .collect();
        if !rows.is_empty() {
            commands.extend(self.entry_commands(&rows));
            commands.extend(self.screenshot_remove_command(&rows));
            commands.extend(self.issue_evidence_upload_commands());
        }
        commands
    }

    fn entry_commands(&self, rows: &[&Entry]) -> Vec<PaletteCommand> {
        let mut commands = Vec::new();
        let entries: Vec<_> = rows
            .iter()
            .map(|row| PaletteOption::new(row.data.id.clone(), row.data.title.clone()))
            .collect();
        let weak = self.weak.clone();
        commands.push(PaletteCommand::sub(
            "Edit evidence…",
            SubList::new("Evidence entry", entries.clone(), move |id, window, cx| {
                _ = weak.update(cx, |this, cx| {
                    this.open_issue_evidence_editor(Some(id), window, cx)
                });
            }),
        ));
        let weak = self.weak.clone();
        commands.push(PaletteCommand::sub(
            "Remove evidence…",
            SubList::new("Evidence entry", entries, move |id, window, cx| {
                _ = weak.update(cx, |this, cx| {
                    this.open_issue_evidence_removal(id, None, window, cx)
                });
            }),
        ));
        commands
    }

    fn screenshot_remove_command(&self, rows: &[&Entry]) -> Option<PaletteCommand> {
        let images = rows
            .iter()
            .flat_map(|row| {
                row.data.media.iter().map(|image| {
                    PaletteOption::new(image.id.clone(), image.file_name.clone())
                        .hint(row.data.title.clone())
                })
            })
            .collect::<Vec<_>>();
        if images.is_empty() {
            return None;
        }
        {
            let weak = self.weak.clone();
            Some(PaletteCommand::sub(
                "Remove evidence screenshot…",
                SubList::new("Evidence screenshot", images, move |id, window, cx| {
                    _ = weak.update(cx, |this, cx| {
                        let entry = this
                            .issue_evidence_rows()
                            .unwrap_or_default()
                            .iter()
                            .find(|row| row.data.media.iter().any(|image| image.id == id.as_ref()))
                            .map(|row| row.data.id.clone());
                        if let Some(entry) = entry {
                            this.open_issue_evidence_removal(&entry, Some(id), window, cx);
                        }
                    });
                }),
            ))
        }
    }
}
