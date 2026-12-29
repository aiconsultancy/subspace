//! The confirmation before a milestone is deleted.

use gpui_kit::component::v_flex;
use gpui_kit::{
    AnyElement, Context, FocusHandle, IntoElement as _, ParentElement as _, Styled as _, Window,
};
use subspace_api_client::projects::{Milestone, MilestoneChange};
use subspace_framework::dashboard::{Tokens, action::Intent};
use subspace_framework::lucide::IconName;

use super::Editor;
use crate::{Projects, Write, confirm::Confirm, initiative};

pub(crate) struct Delete {
    milestone: Milestone,
    focus: FocusHandle,
}

impl Delete {
    pub(super) fn write(&self) -> Write {
        Write::Change(self.milestone.clone(), MilestoneChange::Delete)
    }
}

// qual:allow(coupling, oi) reason: "The Space's one dialog asks before it writes to a milestone."
impl Projects {
    pub(crate) fn confirm_remove(
        &mut self,
        row: Milestone,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.may_write() {
            let focus = cx.focus_handle();
            focus.focus(window, cx);
            self.error = None;
            self.editor = Some(Editor::Delete(Delete {
                milestone: row,
                focus,
            }));
            cx.notify();
        }
    }
}

pub(super) fn render(
    this: &Projects,
    delete: &Delete,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let confirm = Confirm {
        title: "Delete milestone".to_owned(),
        body: v_flex()
            .gap_3()
            .child(format!(
                "Delete “{}”? Issues linked to it will remain in the project.",
                delete.milestone.name
            ))
            .children(initiative::warning(this, tokens))
            .into_any_element(),
        action: ("Delete milestone", IconName::Trash, Intent::Reject),
        ready: this.may_write(),
        running: "Deleting milestone…",
        focus: &delete.focus,
    };
    confirm.render(
        this,
        tokens,
        cx.listener(|this, _, window, cx| this.submit_editor(window, cx)),
        cx,
    )
}
