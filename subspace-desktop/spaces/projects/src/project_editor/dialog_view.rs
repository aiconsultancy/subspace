use gpui_kit::component::Disableable as _;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, ParentElement as _, Role,
    StatefulInteractiveElement as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, dialog_button},
    dialog::{self, DialogWidth},
    feedback, fields,
};
use subspace_framework::lucide::IconName;

use super::{Form, Projects};
use crate::initiative;

pub(in super::super) fn render(
    this: &Projects,
    form: &Form,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    use gpui_kit::Styled as _;
    let busy = this.write_task.is_some();
    dialog::backdrop(
        tokens,
        dialog::frame(tokens, DialogWidth::D780, "Edit project")
            .id("project-editor")
            .test_support()
            .role(Role::Dialog)
            .aria_label("Edit project")
            .child(
                div()
                    .id("edit-project-fields")
                    .min_h_0()
                    .overflow_y_scroll()
                    .child(form.body(busy, tokens, cx)),
            )
            .children(
                this.error
                    .as_ref()
                    .map(|error| fields::field_error(tokens, "project-error", error)),
            )
            .children(initiative::warning(this, tokens))
            .children(
                busy.then(|| feedback::loading_line(tokens, "project-saving", "Saving project…")),
            )
            .child(
                dialog::footer()
                    .child(
                        dialog_button("project-cancel", Intent::Neutral, None, "Cancel")
                            .disabled(busy || form.workflow_pending(cx))
                            .on_click(
                                cx.listener(|this, _, window, cx| this.dismiss_editor(window, cx)),
                            ),
                    )
                    .child(
                        dialog_button(
                            "project-save",
                            Intent::Primary,
                            Some(IconName::Check),
                            "Save changes",
                        )
                        .disabled(this.editable_project().is_none())
                        .on_click(
                            cx.listener(|this, _, window, cx| this.submit_editor(window, cx)),
                        ),
                    ),
            ),
    )
    .into_any_element()
}
