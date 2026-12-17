//! One status line under a request. The latest steps are available on
//! hover and the complete held timeline opens by pointer or keyboard.

use gpui_kit::{
    IntoElement, ParentElement as _, StatefulInteractiveElement as _, Styled as _,
    component::h_flex,
};
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::lucide::IconName;

use super::{Timeline, step_words};
use crate::Irc;

pub(in crate::view::inspector::thread) fn summary(
    timeline: &Timeline,
    board: &Irc,
    buffer: &BufferKey,
) -> impl IntoElement {
    let owner = board.me.clone();
    let expanded = board.threads.status_expanded(buffer);
    let buffer = buffer.clone();
    let icon = if expanded {
        IconName::ChevronDown
    } else {
        IconName::ChevronRight
    };
    let label = summary_label(timeline);
    let action = if expanded { "Hide steps" } else { "Show steps" };
    h_flex().min_w_0().child(
        action_button(
            "irc-thread-status",
            Intent::Quiet,
            Some(icon),
            label.clone(),
        )
        .accessibility_label(format!("{label}. {action}"))
        .tooltip(preview(timeline))
        .track_focus(&board.inspector_thread_status)
        .focus_on_click()
        .aria_expanded(expanded)
        .on_click(move |_, _, cx| {
            _ = owner.update(cx, |board, cx| {
                board.threads.toggle_status(&buffer);
                cx.notify();
            });
        }),
    )
}

fn summary_label(timeline: &Timeline) -> String {
    let Some(last) = timeline.steps.last() else {
        return "Status".into();
    };
    let (label, _, took) = step_words(last, true);
    let agent = if timeline.agent.is_empty() {
        "Status"
    } else {
        &timeline.agent
    };
    format!("{agent} · {label} {took}").trim_end().to_owned()
}

fn preview(timeline: &Timeline) -> String {
    const LATEST: usize = 4;
    let skip = timeline.steps.len().saturating_sub(LATEST);
    let lines = timeline
        .steps
        .iter()
        .enumerate()
        .skip(skip)
        .map(|(index, step)| {
            let (label, time, took) = step_words(step, index + 1 == timeline.steps.len());
            format!("{label} {time} {took}").trim_end().to_owned()
        });
    lines.collect::<Vec<_>>().join("\n")
}
