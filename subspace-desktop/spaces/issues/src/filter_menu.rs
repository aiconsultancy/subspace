//! Assignee, Priority and Filters use the shared anchored, searchable menu.
//! Assignee and Priority are named by their labels alone; Filters wears the
//! funnel glyph.

pub(crate) mod people;

use gpui_kit::{AnyElement, Context, Window};
use subspace_framework::dashboard::action::{filter_button, menu_button};
use subspace_framework::dashboard::menu::{MenuContents, MenuEvent, MenuOption};
use subspace_framework::lucide::{IconName, SvgIcon};

use crate::Issues;
use crate::model::{IssuePriority, ProjectScope, Tab};

pub(crate) const COMPACT: &str = "issues.compact";
const CHILDREN: &str = "children";
const ALL_ASSIGNEES: &str = "assignee:";
const ALL_ASSIGNEES_LABEL: &str = "All assignees";

#[derive(Default)]
pub(crate) struct State {
    opened: Option<(gpui_kit::EntityId, people::Scope)>,
    pub(crate) kind_before_trackers: Option<String>,
    pub(crate) people: Option<people::Directory>,
    pub(crate) saved_scope: Option<String>,
    pub(crate) saved_query: String,
}

#[derive(Clone, Copy)]
pub(crate) enum FilterMenu {
    Assignee,
    Priority,
    More,
}

impl FilterMenu {
    fn facts(self, tab: Tab) -> (&'static str, &'static str, Option<SvgIcon>) {
        match self {
            Self::Assignee
                if tab == Tab::MyIssues && subspace_api_client::capabilities().issue_owners =>
            {
                ("issues-assignee-button", "Owner or assignee", None)
            }
            Self::Assignee if subspace_api_client::capabilities().issue_owners => {
                ("issues-assignee-button", "People", None)
            }
            Self::Assignee => ("issues-assignee-button", "Assignee", None),
            Self::Priority => ("issues-priority-button", "Priority", None),
            Self::More => ("issues-filters-button", "Filters", Some(IconName::Funnel)),
        }
    }

    pub(crate) fn options(self, issues: &Issues) -> Vec<MenuOption> {
        let mut items = match self {
            Self::Assignee => assignees(issues),
            Self::Priority => priorities(issues),
            Self::More => {
                let mut options = if issues.layout.compact {
                    all(issues)
                } else {
                    more(issues)
                };
                if issues.layout.compact {
                    options.push(section(
                        CHILDREN,
                        issues.sub_issues.action(),
                        "Layout",
                        false,
                    ));
                }
                options.push(section(
                    COMPACT,
                    "Compact view",
                    "Layout",
                    issues.layout.compact,
                ));
                options
            }
        };
        // Appending directory rows keeps keyboard focus on the same option.
        items.sort_by_key(people::named);
        items
    }
}

pub(crate) fn button(menu: FilterMenu, issues: &Issues, cx: &mut Context<Issues>) -> AnyElement {
    let (id, label, icon) = menu.facts(issues.tab);
    let active = match menu {
        FilterMenu::Assignee => {
            issues.tab == Tab::MyIssues
                || !issues.filters.assignees.is_empty()
                || !issues.filters.owners.is_empty()
        }
        FilterMenu::Priority => !issues.filters.priorities.is_empty(),
        FilterMenu::More if issues.layout.compact => {
            subspace_issues_core::filters::is_active(&issues.filters)
        }
        FilterMenu::More => issues.filters.has_more(),
    };
    let button = match icon {
        Some(icon) => menu_button(id, icon, label, active),
        None => filter_button(id, label, active),
    }
    .on_click(cx.listener(move |this, _, window, cx| open(menu, this, window, cx)));
    issues.menu_anchors.trigger(id, button, cx)
}

pub(crate) fn open(
    menu: FilterMenu,
    issues: &mut Issues,
    window: &mut Window,
    cx: &mut Context<Issues>,
) {
    let menu = if issues.layout.compact {
        FilterMenu::More
    } else {
        menu
    };
    let (id, label, _) = menu.facts(issues.tab);
    let kept = people::kept(menu, issues.tab);
    let contents = MenuContents::new(label, "Find an option", menu.options(issues)).keep_open(kept);
    let anchor = issues.menu_anchors.anchor(id, cx);
    let Some(entity) = issues.menu_anchors.open(anchor, contents, window, cx) else {
        return;
    };
    let opened = people::scope(issues);
    issues.filter_menu_state.opened = Some((entity.entity_id(), opened.clone()));
    cx.subscribe(&entity, move |this, entity, event: &MenuEvent, cx| {
        if this.menu.as_ref() != Some(&entity) || opened != people::scope(this) {
            return;
        }
        match event {
            MenuEvent::Pick(value) => {
                pick(this, value, cx);
                if value.as_str() == COMPACT {
                    people::refresh(this, menu, entity.clone(), cx);
                }
                if kept {
                    let options = menu.options(this);
                    entity.update(cx, |menu, cx| menu.set_options(options, cx));
                } else {
                    this.menu = None;
                }
            }
            MenuEvent::Close => this.menu = None,
            MenuEvent::Query(_) => {}
        }
        cx.notify();
    })
    .detach();
    issues.menu = Some(entity.clone());
    people::refresh(issues, menu, entity, cx);
    cx.notify();
}

fn pick(issues: &mut Issues, value: &str, cx: &mut Context<Issues>) {
    if value == COMPACT {
        issues.layout.compact = !issues.layout.compact;
        subspace_framework::dashboard::prefs::set(
            cx,
            COMPACT,
            if issues.layout.compact { "on" } else { "off" },
        );
        issues.sync_lines(cx);
    } else if value == CHILDREN {
        issues.toggle_sub_issues(cx);
    } else if issues.tab == Tab::MyIssues && value == ALL_ASSIGNEES {
        issues.set_tab(Tab::All, cx);
    } else {
        if !people::allowed(issues, value, cx) {
            return;
        }
        apply_choice(issues, value);
        issues.rescope(cx);
    }
}

fn apply_choice(issues: &mut Issues, value: &str) {
    if value.starts_with("type:") {
        issues.filter_menu_state.kind_before_trackers = None;
    }
    issues.filters.pick(value);
}

/// The compact menu and the set of options a saved filter may replay.
pub(crate) fn all(issues: &Issues) -> Vec<MenuOption> {
    let mut options = assignees(issues);
    for option in &mut options {
        option
            .section
            .get_or_insert_with(|| FilterMenu::Assignee.facts(issues.tab).1.into());
    }
    options.extend(priorities(issues).into_iter().map(|option| MenuOption {
        section: Some("Priority".into()),
        ..option
    }));
    options.extend(more(issues));
    options
}

fn assignees(issues: &Issues) -> Vec<MenuOption> {
    if issues.tab == Tab::MyIssues {
        return vec![
            MenuOption::new("assignee:me", "Me").checked(true),
            MenuOption::new(ALL_ASSIGNEES, ALL_ASSIGNEES_LABEL),
        ];
    }
    people::options(issues)
}

fn priorities(issues: &Issues) -> Vec<MenuOption> {
    let mut options = (0..=i32::from(subspace_issues_core::filters::MAX_PRIORITY))
        .map(|value| {
            MenuOption::new(
                format!("priority:{value}"),
                IssuePriority::from_value(value).label(),
            )
            .checked(issues.filters.priorities.contains(&(value as u8)))
        })
        .collect::<Vec<_>>();
    options.push(
        MenuOption::new("priorities", "Any priority").checked(issues.filters.priorities.is_empty()),
    );
    options
}

fn more(issues: &Issues) -> Vec<MenuOption> {
    let filters = &issues.filters;
    let mut options = statuses(issues);
    options.push(section(
        "status",
        "Any status",
        "Status",
        filters.states.is_empty() && filters.state_types.is_empty(),
    ));
    for (value, label) in [
        ("", "All types"),
        ("issue", "Issues"),
        ("tracker", "Trackers"),
    ] {
        options.push(section(
            &format!("type:{value}"),
            label,
            "Type",
            filters.kind.as_deref().unwrap_or_default() == value,
        ));
    }
    for (value, label) in [
        ("", "Any due date"),
        ("overdue", "Overdue"),
        ("thisWeek", "Due this week"),
        ("none", "No due date"),
    ] {
        options.push(section(
            &format!("due:{value}"),
            label,
            "Due date",
            filters.due.as_deref().unwrap_or_default() == value,
        ));
    }
    options.push(section(
        "archived",
        "Show archived",
        "Visibility",
        filters.archived,
    ));
    options
}

fn section(value: &str, label: &str, heading: &str, checked: bool) -> MenuOption {
    MenuOption {
        section: Some(heading.to_owned().into()),
        ..MenuOption::new(value.to_owned(), label.to_owned()).checked(checked)
    }
}

fn allowed(tab: Tab, kind: &str) -> bool {
    match tab {
        Tab::Active => matches!(kind, "unstarted" | "started"),
        Tab::Backlog => kind == "backlog",
        Tab::MyIssues | Tab::All => true,
    }
}

fn statuses(issues: &Issues) -> Vec<MenuOption> {
    if let ProjectScope::Project(key) = &issues.project {
        return issues
            .projects
            .iter()
            .filter(|project| &project.key == key)
            .flat_map(|project| &project.states)
            .filter(|state| allowed(issues.tab, &state.kind))
            .map(|state| {
                section(
                    &format!("state:{}", state.id),
                    &state.name,
                    "Status",
                    issues.filters.states.contains(&state.id),
                )
            })
            .collect();
    }
    [
        ("triage", "Triage"),
        ("backlog", "Backlog"),
        ("unstarted", "Todo"),
        ("started", "In progress"),
        ("completed", "Done"),
        ("canceled", "Cancelled"),
        ("duplicate", "Duplicate"),
    ]
    .into_iter()
    .filter(|(kind, _)| allowed(issues.tab, kind))
    .map(|(kind, label)| {
        section(
            &format!("stateType:{kind}"),
            label,
            "Status",
            issues.filters.state_types.iter().any(|value| value == kind),
        )
    })
    .collect()
}
