use gpui_kit::Context;
use subspace_framework::dashboard::{PaletteCommand, PaletteOption, SubList};

use super::{Entry, EvidenceNotice};
use crate::Issues;

// qual:allow(coupling, oi) reason: "Palette commands use the same permission checks and handlers as the Evidence section."
impl Issues {
    pub(crate) fn issue_evidence_commands(&self) -> Vec<PaletteCommand> {
        let mut commands = Vec::new();
        let can_open = self.can_open_issue_evidence_dialog();
        if can_open && self.can_add_issue_evidence() {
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
            && !self.issue_evidence_offline()
        {
            let weak = self.weak.clone();
            commands.push(PaletteCommand::callback(
                "Retry loading evidence",
                move |_, cx| {
                    _ = weak.update(cx, |this, cx| this.read_issue_evidence(cx));
                },
            ));
        }
        let rows: Vec<_> = self
            .issue_evidence_rows()
            .unwrap_or_default()
            .iter()
            .filter(|entry| self.can_edit_issue_evidence(entry))
            .collect();
        if can_open && !rows.is_empty() {
            commands.extend(self.entry_commands(&rows));
            commands.extend(self.screenshot_remove_command(&rows));
        }
        self.issue_evidence_upload_commands(&mut commands);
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

    fn issue_evidence_upload_commands(&self, commands: &mut Vec<PaletteCommand>) {
        let Some(key) = &self.issue_view.issue_evidence.key else {
            return;
        };
        let mut retry = Vec::new();
        let mut dismiss = Vec::new();
        for (entry, id, file, retryable) in self.issue_evidence.writes.uploads.stopped(&key.issue) {
            if let Some(entry) = self.issue_evidence_entry(entry) {
                let option = PaletteOption::new(id.to_string(), file.to_owned());
                if retryable && self.can_edit_issue_evidence(entry) {
                    retry.push(option.clone());
                }
                dismiss.push(option);
            }
        }
        commands.extend(self.upload_command(
            "Retry evidence screenshot upload…",
            retry,
            Self::retry_issue_evidence_screenshot,
        ));
        commands.extend(self.upload_command(
            "Dismiss evidence screenshot upload…",
            dismiss,
            Self::dismiss_issue_evidence_screenshot,
        ));
    }

    fn upload_command(
        &self,
        label: &'static str,
        options: Vec<PaletteOption>,
        action: fn(&mut Self, u64, &mut Context<Self>),
    ) -> Option<PaletteCommand> {
        if options.is_empty() {
            return None;
        }
        let weak = self.weak.clone();
        Some(PaletteCommand::sub(
            label,
            SubList::new("Screenshot upload", options, move |id, _, cx| {
                if let Ok(id) = id.parse() {
                    _ = weak.update(cx, |this, cx| action(this, id, cx));
                }
            }),
        ))
    }
}
