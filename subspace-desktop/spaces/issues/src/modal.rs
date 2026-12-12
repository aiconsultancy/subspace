use gpui_kit::{Context, Window};

use crate::Issues;

pub(crate) enum IssueDialog {
    Evidence,
    Media,
    Decision,
}

// qual:allow(coupling, oi) reason: "The active dialog coordinates shell dismissal and board input routing."
impl Issues {
    pub(crate) fn issue_dialog(&self) -> Option<IssueDialog> {
        if self.issue_evidence_dialog_open() {
            Some(IssueDialog::Evidence)
        } else if self.media.is_open() {
            Some(IssueDialog::Media)
        } else if self.decision.is_some() {
            Some(IssueDialog::Decision)
        } else {
            None
        }
    }

    pub(crate) fn can_open_issue_evidence_dialog(&self) -> bool {
        self.issue_dialog().is_none()
            && self.document.is_none()
            && !self.full_editor_active()
            && !self
                .project_move
                .as_ref()
                .is_some_and(|state| state.confirming)
    }

    pub(crate) fn dismiss_issue_dialog(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        match self.issue_dialog() {
            Some(IssueDialog::Evidence) => self.dismiss_issue_evidence_dialog(window, cx),
            Some(IssueDialog::Media) => self.close_image(window, cx),
            Some(IssueDialog::Decision) => {
                return self.close_text(window, cx) || crate::decision::close(self, window, cx);
            }
            None => return false,
        }
        true
    }
}
