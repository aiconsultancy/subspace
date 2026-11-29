//! The compact status of every reporting agent on a shared request.

use gpui_kit::component::marker::Marker;
use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::{AnyElement, IntoElement as _, ParentElement as _, Styled as _};
use subspace_framework::dashboard::Tokens;

use super::{Shown, settled_glyph, status_icon};

/// A compact account-by-account status under a shared request.
pub(super) fn group(id: &str, shown: &[Shown], tokens: &Tokens) -> (String, Marker) {
    let spoken = shown
        .iter()
        .map(|agent| format!("{}: {}", agent.agent, group_status(agent)))
        .collect::<Vec<_>>()
        .join(". ");
    let statuses = h_flex()
        .min_w_0()
        .flex_wrap()
        .gap_2()
        .children(shown.iter().map(|agent| group_agent(id, agent, tokens)));
    let marker = Marker::new()
        .text_size(tokens.caption_size())
        .rounded(tokens.control_radius)
        .border_1()
        .border_color(tokens.line)
        .px_2()
        .py_1()
        .child(statuses);
    (spoken, marker)
}

fn group_agent(id: &str, agent: &Shown, tokens: &Tokens) -> AnyElement {
    let icon = match agent.settled {
        Some(settled) => {
            let (icon, tone) = settled_glyph(settled);
            Icon::from(icon)
                .xsmall()
                .text_color(tokens.tone(tone))
                .into_any_element()
        }
        None => status_icon(&format!("{id}:{}", agent.agent), agent),
    };
    h_flex()
        .gap_1()
        .child(icon)
        .child(format!("{} · {}", agent.agent, group_status(agent)))
        .into_any_element()
}

fn group_status(agent: &Shown) -> &'static str {
    if agent.stale.is_some() {
        "Stale"
    } else {
        agent.label
    }
}
