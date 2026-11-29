//! Thread-specific presentation inside the inline reference renderer.

use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::{Div, Role, Stateful, StatefulInteractiveElement as _};

use crate::markup::Ref;
use crate::text::{Opens, RefTooltip, look::Look};
use crate::thread::permalink::fallback;

pub(super) fn label(found: &Opens, look: &Option<Look>) -> Option<String> {
    let Opens::Ref(Ref::Thread(channel, _)) = found else {
        return None;
    };
    Some(match look {
        Some(Look::ThreadTitle(title)) => title.clone(),
        _ => fallback(channel),
    })
}

pub(super) fn trigger(
    trigger: Stateful<Div>,
    found: &Opens,
    label: &str,
    tooltip: &RefTooltip,
) -> Stateful<Div> {
    let Opens::Ref(found @ Ref::Thread(..)) = found else {
        return trigger;
    };
    let tooltip = tooltip.clone();
    let found = found.clone();
    trigger
        .role(Role::Link)
        .aria_label(label.to_owned())
        .hoverable_tooltip(move |window, cx| {
            tooltip(&found, window, cx)
                .unwrap_or_else(|| Tooltip::new("Open thread").build(window, cx))
        })
}
