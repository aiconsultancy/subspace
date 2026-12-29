use gpui_kit::{AnyElement, App, Context, IntoElement as _};
use subspace_client_fleet::model::CrewContext;
use subspace_framework::dashboard::DashboardEvent;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::panel::IconName;

use crate::Irc;
use crate::view::inspector::diffs;

use super::{ProjectLinks, Selection};

pub(super) fn available(selection: &Selection, cx: &App) -> bool {
    diffs::available(&selection.fleet, cx)
}

pub(super) fn button(
    links: ProjectLinks<'_>,
    context: &CrewContext,
    key: &str,
    name: &str,
    cx: &Context<Irc>,
) -> Option<AnyElement> {
    let crew = links.crew_diff?;
    if context.git.as_ref()?.error.is_some() {
        return None;
    }
    let navigation = diffs::navigation(
        links.buffer,
        &crew.fleet,
        &crew.ship,
        &crew.member,
        context.project.as_deref(),
    );
    Some(
        action_button(
            format!("irc-crew-diff:{key}"),
            Intent::Quiet,
            Some(IconName::FileDiff),
            "View diff",
        )
        .accessibility_label(format!("View diff for {name}"))
        .on_click(
            cx.listener(move |_, _, _, cx| cx.emit(DashboardEvent::Navigate(navigation.clone()))),
        )
        .into_any_element(),
    )
}
