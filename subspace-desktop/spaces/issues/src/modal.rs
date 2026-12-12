use gpui_kit::{Context, Window};

use crate::Issues;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum IssueModal {
    Document,
    ProjectMove,
    Editor,
    InlineProjectMove,
    InlineEditor,
    Evidence,
    Media,
    Decision,
}

// qual:allow(coupling, oi) reason: "The active modal coordinates rendering, input routing and dismissal for the Issues Space."
impl Issues {
    pub(crate) fn blocking_modal(&self) -> Option<IssueModal> {
        match () {
            _ if self.document.is_some() => Some(IssueModal::Document),
            _ if self
                .project_move
                .as_ref()
                .is_some_and(|state| state.confirming) =>
            {
                Some(IssueModal::ProjectMove)
            }
            _ if self.full_editor_active() => Some(IssueModal::Editor),
            _ if self.issue_evidence_dialog_open() => Some(IssueModal::Evidence),
            _ if self.media.is_open() => Some(IssueModal::Media),
            _ if self.decision.is_some() => Some(IssueModal::Decision),
            _ if self.project_move.is_some() => Some(IssueModal::InlineProjectMove),
            _ if self.editor.is_some() => Some(IssueModal::InlineEditor),
            _ => None,
        }
    }

    pub(crate) fn dismiss_blocking_modal(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        match self.blocking_modal() {
            Some(IssueModal::Document) => self.close_document(cx),
            Some(IssueModal::ProjectMove | IssueModal::InlineProjectMove) => {
                self.close_project_move(window, cx)
            }
            Some(IssueModal::Editor | IssueModal::InlineEditor) => {
                self.cancel_issue_editor(window, cx)
            }
            Some(IssueModal::Evidence) => self.dismiss_issue_evidence_dialog(window, cx),
            Some(IssueModal::Media) => self.close_image(window, cx),
            Some(IssueModal::Decision) => {
                if !self.close_text(window, cx) {
                    crate::decision::close(self, window, cx);
                }
            }
            None => return false,
        }
        true
    }
}
