use gpui_kit::{AnyElement, App, Context, IntoElement as _};
use subspace_client_fleet::model::CrewContext;
use subspace_client_fleet::{FleetApi, navigation::OpenCrewDiff};
use subspace_framework::dashboard::DashboardEvent;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::dashboard::panel::IconName;

use crate::Irc;

use super::{ProjectLinks, Selection};

pub(super) fn available(selection: &Selection, cx: &App) -> bool {
    FleetApi::current(cx).is_some_and(|api| api.read(cx).supports_crew_diffs(&selection.fleet))
        && contracts::navigation_target(crate::ID, MessageKey::request::<OpenCrewDiff>(), cx)
            .is_some()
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
    let mut navigation = OpenCrewDiff::navigation_for(
        &crew.fleet,
        &crew.ship,
        &crew.member,
        context.project.as_deref(),
    );
    navigation.origin = crate::back::place(links.buffer);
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
