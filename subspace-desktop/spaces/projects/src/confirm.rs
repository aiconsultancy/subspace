//! The dialog that asks before a change that is hard to take back.

use gpui_kit::component::Disableable as _;
use gpui_kit::{
    AnyElement, App, ClickEvent, Context, FocusHandle, InteractiveElement as _, ParentElement as _,
    Role, StatefulInteractiveElement as _, TestSupportExt as _, Window,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, dialog_button},
    dialog::{self, DialogWidth},
    feedback, fields,
};
use subspace_framework::lucide::IconName;

use crate::Projects;

pub(crate) struct Confirm<'a> {
    pub(crate) title: String,
    pub(crate) body: AnyElement,
    pub(crate) action: (&'static str, IconName, Intent),
    /// Whether the person has chosen all that the action needs.
    pub(crate) ready: bool,
    /// What shows while the action runs.
    pub(crate) running: &'static str,
    pub(crate) focus: &'a FocusHandle,
}

impl Confirm<'_> {
    pub(crate) fn render(
        self,
        this: &Projects,
        tokens: &Tokens,
        on_confirm: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
        cx: &Context<Projects>,
    ) -> AnyElement {
        let busy = this.write_task.is_some();
        let (label, icon, intent) = self.action;
        let error = this.error.as_ref();
        let footer = dialog::footer()
            .child(
                dialog_button("confirm-cancel", Intent::Neutral, None, "Cancel")
                    .disabled(busy)
                    .on_click(cx.listener(|this, _, window, cx| this.dismiss_editor(window, cx))),
            )
            .child(
                dialog_button("confirm-action", intent, Some(icon), label)
                    .disabled(busy || !self.ready)
                    .on_click(on_confirm),
            );
        dialog::backdrop(
            tokens,
            dialog::frame(tokens, DialogWidth::D600, self.title.clone())
                .id("confirm-dialog")
                .test_support()
                .role(Role::Dialog)
                .aria_label(self.title)
                .track_focus(self.focus)
                .child(self.body)
                .children(error.map(|error| fields::field_error(tokens, "confirm-error", error)))
                .children(
                    busy.then(|| feedback::loading_line(tokens, "confirm-running", self.running)),
                )
                .child(footer),
        )
    }
}
