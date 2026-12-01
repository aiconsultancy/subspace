//! The crew card and one inspector row per Fleet API project.

use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, Context, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _,
    Role, SharedString, StatefulInteractiveElement as _, Styled as _, div,
};
use subspace_client_fleet::model::{CrewContext, CrewMember};
use subspace_client_fleet::{FleetApi, navigation::OpenCrewDiff};
use subspace_client_irc::BufferKey;
use subspace_framework::dashboard::DashboardEvent;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::badge::Pill;
use subspace_framework::dashboard::contracts::{self, MessageKey};
use subspace_framework::dashboard::panel::IconName;
use subspace_framework::dashboard::{Tokens, feedback, workspace};

use crate::live::ship::state_word;
use crate::{Irc, pull_requests};

use super::super::ship::state_tone;
use super::Selection;
use super::state::TaskPreviews;

mod observations;
mod task_text;
use observations::Project;
pub(super) use task_text::TaskPages;
use task_text::{TaskRows, visible};

type Facts = Vec<(&'static str, String)>;

#[derive(Clone, Copy)]
struct ProjectLinks<'a> {
    buffer: &'a BufferKey,
    crew_diff: Option<&'a Selection>,
}

pub(super) fn view(
    member: &CrewMember,
    previews: &TaskPreviews<'_>,
    selection: &Selection,
    buffer: &BufferKey,
    cx: &Context<Irc>,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    let empty = member
        .contexts
        .is_empty()
        .then(|| feedback::empty_line(&tokens, "irc-crew-no-projects", "No projects reported."));
    let unconfirmed = selection.state.task_text_unconfirmed().then(|| feedback::empty_line(
        &tokens,
        "irc-crew-unconfirmed-task-text",
        "This Stargate doesn't confirm that task text is complete. It may be shortened or have parts replaced. Update Stargate to see the full text.",
    ));
    let links = ProjectLinks {
        buffer,
        crew_diff: diff_available(selection, cx).then_some(selection),
    };
    let projects = workspace::section("Projects", cx)
        .gap_3()
        .children(empty)
        .children(unconfirmed)
        .children(member.contexts.iter().enumerate().map(|(index, context)| {
            let rows = TaskRows {
                key: project_key(context.project.as_deref(), index),
                partial: previews.fields(context.project.as_deref()),
                pages: &selection.pages,
            };
            project_row(context, rows, links, index > 0, cx)
        }));
    v_flex()
        .w_full()
        .min_w_0()
        .gap_4()
        .child(member_summary(member, cx))
        .child(projects)
        .into_any_element()
}

fn member_summary(member: &CrewMember, cx: &App) -> impl IntoElement {
    let tokens = Tokens::current(cx);
    let title = SharedString::from(visible(nonempty(&member.name).unwrap_or(&member.id)));
    let title = div()
        .id("irc-crew-name")
        .role(Role::Heading)
        .aria_label(title.clone())
        .min_w_0()
        .text_size(tokens.row_font)
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(tokens.fg_strong)
        .child(title);
    let pill = Pill::new(
        "irc-crew-state",
        state_word(member.activity).unwrap_or("Unknown"),
    )
    .hue(state_tone(member.activity));
    v_flex()
        .min_w_0()
        .w_full()
        .gap_1()
        .child(
            h_flex()
                .min_w_0()
                .flex_wrap()
                .gap_2()
                .mb_1()
                .child(title)
                .child(pill),
        )
        .children(fact_rows(member_facts(member), cx))
}

fn member_facts(member: &CrewMember) -> Facts {
    let mut facts = Facts::new();
    optional(&mut facts, "Model", member.model.as_deref());
    let (id, status) = member.current_task().map_or(("None", None), |task| {
        (task.id.as_str(), Some(task_text::status_label(task.status)))
    });
    optional(&mut facts, "Current task", Some(id));
    optional(&mut facts, "Task status", status);
    facts
}

fn fact_rows(facts: Facts, cx: &App) -> impl Iterator<Item = AnyElement> {
    facts.into_iter().map(|(label, value)| {
        workspace::fact_with_wide_label(label, fact_text(visible(&value)), cx).into_any_element()
    })
}

fn fact_text(value: String) -> impl IntoElement {
    let text = SharedString::from(value);
    div()
        .w_full()
        .min_w_0()
        .whitespace_normal()
        .child(text.clone())
        .test_text(text)
}

fn project_row(
    context: &CrewContext,
    rows: TaskRows<'_>,
    links: ProjectLinks<'_>,
    separated: bool,
    cx: &Context<Irc>,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    let buffer = links.buffer.clone();
    let project = Project::of(context);
    let key = &rows.key;
    let name = visible(&project.name);
    let actions = project
        .pull_request
        .zip(context.pull_request.as_ref())
        .map(|(link, pr)| {
            action_button(format!("irc-crew-pr:{key}"), Intent::Quiet, None, "Open PR")
                .accessibility_label(pr_button_name(pr.number, &name))
                .on_click(cx.listener(move |_, _, _, cx| pull_requests::open(&link, &buffer, cx)))
                .into_any_element()
        });
    let diff = diff_action(links, context, key, &name, cx);
    let actions = (actions.is_some() || diff.is_some()).then(|| {
        h_flex()
            .min_w_0()
            .flex_wrap()
            .gap_2()
            .children(actions)
            .children(diff)
    });
    v_flex()
        .id(format!("irc-crew-project:{key}"))
        .w_full()
        .min_w_0()
        .items_start()
        .gap_1()
        .when(separated, |row| {
            row.border_t_1().border_color(tokens.line).pt_3()
        })
        .child(
            div()
                .id("heading")
                .role(Role::Heading)
                .aria_label(name.clone())
                .text_size(tokens.secondary_size())
                .font_weight(FontWeight::SEMIBOLD)
                .child(name),
        )
        .children(project_state(context, cx))
        .children(task_text::rows(context.current.as_ref(), &rows, cx))
        .children(fact_rows(project.facts, cx))
        .children(actions)
        .into_any_element()
}

fn diff_available(selection: &Selection, cx: &App) -> bool {
    FleetApi::current(cx).is_some_and(|api| api.read(cx).supports_crew_diffs(&selection.fleet))
        && contracts::navigation_target(crate::ID, MessageKey::request::<OpenCrewDiff>(), cx)
            .is_some()
}

fn diff_action(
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
    let request = OpenCrewDiff {
        fleet: crew.fleet.clone(),
        ship: crew.ship.clone(),
        member: crew.member.clone(),
        project: context.project.clone(),
    };
    let mut navigation = request.navigation();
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

fn project_state(context: &CrewContext, cx: &App) -> Option<AnyElement> {
    state_word(context.activity)
        .map(|state| workspace::fact_with_wide_label("State", state, cx).into_any_element())
}

fn project_key(project: Option<&str>, index: usize) -> String {
    project.filter(|name| !name.is_empty()).map_or_else(
        || format!("default:{index}"),
        |name| format!("named:{name}"),
    )
}

fn pr_button_name(number: u64, project: &str) -> String {
    format!("Open PR #{number} for {project}")
}

fn nonempty(text: &str) -> Option<&str> {
    (!text.is_empty()).then_some(text)
}

fn optional(facts: &mut Facts, label: &'static str, value: Option<&str>) {
    if let Some(value) = value.and_then(nonempty) {
        facts.push((label, value.to_owned()));
    }
}

#[cfg(test)]
#[path = "detail_tests.rs"]
mod tests;
