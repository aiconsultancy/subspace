use gpui_kit::component::{Disableable as _, h_flex};
use gpui_kit::{Context, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::documents::{DocumentTypeRow, TypeChange};
use subspace_framework::dashboard::action::{Intent, action_button};

use super::Types;

pub(super) fn render(
    row: &DocumentTypeRow,
    manage: bool,
    enabled: bool,
    cx: &Context<Types>,
) -> impl IntoElement {
    let rename = row.clone();
    let change = row.clone();
    let status = if row.choice.is_active {
        "Active"
    } else {
        "Retired"
    };
    let action = if row.choice.is_active {
        "Retire"
    } else {
        "Restore"
    };
    let mut line = h_flex()
        .gap_2()
        .child(div().child(format!("{} · {status}", row.choice.name)));
    if manage {
        line = line
            .child(
                action_button(
                    format!("document-type-rename:{}", row.choice.id),
                    Intent::Quiet,
                    None,
                    "Rename",
                )
                .disabled(!enabled)
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.selected = Some(rename.clone());
                    this.name.update(cx, |input, cx| {
                        input.set_value(&rename.choice.name, window, cx)
                    });
                    cx.notify();
                })),
            )
            .child(
                action_button(
                    format!("document-type-active:{}", row.choice.id),
                    Intent::Quiet,
                    None,
                    action,
                )
                .disabled(!enabled)
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.write(
                        TypeChange::SetActive(change.clone(), !change.choice.is_active),
                        cx,
                    );
                })),
            );
    }
    line
}
