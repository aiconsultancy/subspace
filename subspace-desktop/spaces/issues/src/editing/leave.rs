use gpui_kit::{Context, PromptLevel, Window};
use subspace_framework::dashboard::{ContinueSpaceChange, DashboardEvent, Toast};

use super::Phase;
use crate::Issues;

const KEEP_EDITING: &str = "Keep editing";
const SAVE_AND_LEAVE: &str = "Save and leave";
const DISCARD_AND_LEAVE: &str = "Discard and leave";

// qual:allow(coupling, oi) reason: "Leaving coordinates the native prompt, the issue editor and the shell continuation."
impl Issues {
    pub(crate) fn prepare_to_leave_issue(
        &mut self,
        resume: ContinueSpaceChange,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(editor) = &mut self.editor else {
            return true;
        };
        if editor.busy() {
            cx.emit(DashboardEvent::Toast(Toast::info(
                "Wait for the issue operation to finish before leaving.",
            )));
            return false;
        }
        if editor.leave_prompt_open || editor.after_save.is_some() {
            return false;
        }
        if !editor.dirty(cx) {
            return true;
        }

        let choices: &[&str] = match editor.phase {
            Phase::Editing | Phase::Failed(_) | Phase::Checked => {
                &[KEEP_EDITING, SAVE_AND_LEAVE, DISCARD_AND_LEAVE]
            }
            _ => &[KEEP_EDITING, DISCARD_AND_LEAVE],
        };
        editor.leave_prompt_open = true;
        let key = editor.key.value();
        let answer = window.prompt(
            PromptLevel::Warning,
            "Unsaved issue changes",
            Some("Save or discard your changes before leaving Issues."),
            choices,
            cx,
        );
        cx.spawn_in(window, async move |this, cx| {
            let choice = answer.await.ok().and_then(|index| choices.get(index));
            let _ = this.update_in(cx, |this, window, cx| {
                this.finish_leave_prompt(key, choice.copied(), resume, window, cx);
            });
        })
        .detach();
        false
    }

    fn finish_leave_prompt(
        &mut self,
        key: u64,
        choice: Option<&str>,
        resume: ContinueSpaceChange,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(editor) = self.current_editor(key) else {
            return;
        };
        editor.leave_prompt_open = false;
        match choice {
            Some(SAVE_AND_LEAVE) => {
                editor.discard = false;
                self.save_issue_editor(window, cx);
                if let Some(editor) = self.current_editor(key)
                    && matches!(editor.phase, Phase::Sending | Phase::ConfirmingChildren(_))
                {
                    editor.after_save = Some(resume);
                }
            }
            Some(DISCARD_AND_LEAVE) => {
                self.close_issue_editor(window, cx);
                resume(window, cx);
            }
            _ => {}
        }
    }
}
