use std::collections::{HashMap, HashSet};

use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    AnyElement, Context, FontWeight, IntoElement, ParentElement as _, Styled as _, div,
};
use subspace_api_client::memberships::{Candidate, Member, Role};
use subspace_framework::{
    dashboard::{
        Tokens,
        action::{Intent, action_button},
    },
    lucide::IconName,
};

use super::{Change, RosterData, Target, request, scroll_list};
use crate::Projects;

pub(super) fn render(
    data: &RosterData,
    target: &Target,
    query: &str,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let people = people(data, query);
    if people.is_empty() {
        return div()
            .text_color(tokens.muted)
            .child("No matching people.")
            .into_any_element();
    }
    let instructions = if target.remove_only {
        "You can remove existing direct roles from this project."
    } else {
        "Direct roles. Removing a role keeps any inherited access."
    };
    scroll_list("members-people")
        .child(div().text_color(tokens.muted).child(instructions))
        .children(
            people
                .into_iter()
                .take(super::MAX_ROWS)
                .map(|person| row(person, data.roster.version, target.remove_only, tokens, cx)),
        )
        .into_any_element()
}

struct Row<'a> {
    id: &'a str,
    name: &'a str,
    username: Option<&'a str>,
    role: Option<Role>,
    owner: bool,
    available: bool,
}

fn people<'a>(data: &'a RosterData, query: &str) -> Vec<Row<'a>> {
    let roles: HashMap<_, _> = data
        .roster
        .members
        .iter()
        .map(|member| (member.user_id.as_str(), member.role))
        .collect();
    let active: HashSet<_> = data
        .people
        .iter()
        .map(|person| person.id.as_str())
        .collect();
    let owner = data.roster.owner_id.as_deref();
    let known = data
        .people
        .iter()
        .map(|person| active_row(person, roles.get(person.id.as_str()).copied(), owner));
    let former = data
        .roster
        .members
        .iter()
        .filter(|member| !active.contains(member.user_id.as_str()))
        .map(|member| former_row(member, owner));
    let mut matched: Vec<_> = known
        .chain(former)
        .filter(|row| matches_person(row, query))
        .collect();
    matched.sort_by_key(|row| !row.owner && row.role.is_none());
    matched
}

fn active_row<'a>(person: &'a Candidate, role: Option<Role>, owner: Option<&str>) -> Row<'a> {
    Row {
        id: &person.id,
        name: &person.display_name,
        username: person.username.as_deref(),
        role,
        owner: owner == Some(&person.id),
        available: true,
    }
}

fn former_row<'a>(member: &'a Member, owner: Option<&str>) -> Row<'a> {
    Row {
        id: &member.user_id,
        name: &member.display_name,
        username: None,
        role: Some(member.role),
        owner: owner == Some(&member.user_id),
        available: false,
    }
}

fn matches_person(row: &Row, query: &str) -> bool {
    row.name.to_lowercase().contains(query)
        || row
            .username
            .is_some_and(|username| username.to_lowercase().contains(query))
}

fn row(
    person: Row,
    version: u64,
    remove_only: bool,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> AnyElement {
    let name = v_flex()
        .min_w_0()
        .flex_1()
        .child(
            div()
                .font_weight(FontWeight::MEDIUM)
                .truncate()
                .child(person.name.to_owned()),
        )
        .child(
            div()
                .text_size(tokens.caption_size())
                .text_color(tokens.muted)
                .truncate()
                .child(role_text(&person)),
        );
    let choices = [
        (Some(Role::Viewer), "Viewer", IconName::Eye),
        (Some(Role::Contributor), "Contributor", IconName::Pencil),
        (None, "Remove", IconName::X),
    ];
    h_flex()
        .gap_2()
        .py_2()
        .border_b_1()
        .border_color(tokens.sidebar_line)
        .child(name)
        .children(
            choices
                .into_iter()
                .filter(|(role, _, _)| match role {
                    Some(_) => !remove_only && !person.owner && person.available,
                    None => person.role.is_some(),
                })
                .map(|choice| role_button(&person, choice, version, cx)),
        )
        .into_any_element()
}

fn role_text(person: &Row) -> String {
    let role = match (person.owner, person.role) {
        (true, _) => "Owner",
        (false, Some(Role::Viewer)) => "Viewer",
        (false, Some(Role::Contributor)) => "Contributor",
        (false, None) => "No direct role",
    };
    match (person.username, person.available) {
        (Some(username), _) => format!("{role} · {username}"),
        (None, false) => format!("{role} · Former member"),
        _ => role.into(),
    }
}

fn role_button(
    person: &Row,
    (role, label, icon): (Option<Role>, &'static str, IconName),
    version: u64,
    cx: &Context<Projects>,
) -> impl IntoElement {
    let user = person.id.to_owned();
    action_button(
        format!("members-{}-{user}", label.to_lowercase()),
        if role.is_none() {
            Intent::Reject
        } else {
            Intent::Neutral
        },
        Some(icon),
        label,
    )
    .accessibility_label(format!("{label} for {}", person.name))
    .disabled(role == person.role)
    .on_click(cx.listener(move |board, _, _, cx| {
        request(
            board,
            Some(Change {
                user: user.clone(),
                role,
                version,
            }),
            cx,
        );
    }))
}
