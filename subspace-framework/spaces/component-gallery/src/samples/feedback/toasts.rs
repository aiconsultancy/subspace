//! Toasts: information, an error, and one with an action such as Undo,
//! each shown by its button.

use gpui_kit::{Context, IntoElement, Window};
use subspace_dashboard::action::{self, Intent};
use subspace_dashboard::{DashboardEvent, Toast, Tokens};
use subspace_lucide::IconName;

use crate::ComponentGallery;
use crate::samples::{Sample, sample};

pub(in crate::samples) fn toasts(
    _: &ComponentGallery,
    _: &Tokens,
    _: &mut Window,
    cx: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    vec![
        sample(
            "Info",
            button("info", IconName::Info, "Show info toast", info, cx),
        ),
        sample(
            "Error",
            button(
                "error",
                IconName::TriangleAlert,
                "Show error toast",
                error,
                cx,
            ),
        ),
        sample(
            "With an action, such as Undo",
            button("action", IconName::Undo2, "Show toast with Undo", undo, cx),
        ),
    ]
}

fn button(
    id: &str,
    icon: IconName,
    label: &'static str,
    toast: fn(&mut Context<ComponentGallery>) -> Toast,
    cx: &Context<ComponentGallery>,
) -> impl IntoElement {
    action::action_button(
        format!("gallery-sample:toast-{id}"),
        Intent::Neutral,
        Some(icon),
        label,
    )
    .on_click(cx.listener(move |_, _, _, cx| {
        let toast = toast(cx);
        cx.emit(DashboardEvent::Toast(toast));
    }))
}

fn info(_: &mut Context<ComponentGallery>) -> Toast {
    Toast::info("Sample information toast from the Component gallery.")
}

fn error(_: &mut Context<ComponentGallery>) -> Toast {
    Toast::error("Sample error toast from the Component gallery.")
}

/// Undo answers with a toast of its own, through the gallery that sent it.
fn undo(cx: &mut Context<ComponentGallery>) -> Toast {
    let gallery = cx.weak_entity();
    Toast::info("Marked 3 fixture notifications read.").action("Undo", move |_, cx| {
        _ = gallery.update(cx, |_, cx| {
            cx.emit(DashboardEvent::Toast(Toast::info("Undone.")));
        });
    })
}
