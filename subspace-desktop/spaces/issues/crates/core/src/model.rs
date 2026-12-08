//! The list's tabs, project scope, sub-issue mode, and the workflow-state and
//! priority vocabularies. Subspace API's records stay its DTOs; nothing here
//! holds issue content, and the glyphs and tones the views draw stay in the
//! Space.

use subspace_api_client::ListTab;
use subspace_api_client::model::Project;

/// Whether the desktop's projects are NETT issue teams, so Issues names them so.
pub fn teams() -> bool {
    subspace_api_client::backend() == subspace_api_client::Backend::Nett
}

/// The list's tabs in Subspace API's order, with their keys `1`–`4`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Tab {
    MyIssues,
    #[default]
    Active,
    Backlog,
    All,
}

/// A tab's label, its stored key, Subspace API's wording when it lists
/// nothing, and the hub's tab predicate. The views add the glyph.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TabSpec {
    pub label: &'static str,
    /// The value stored in the `issues.tab` preference.
    pub key: &'static str,
    pub empty: &'static str,
    pub list: ListTab,
}

/// Each tab, in [`Tab`]'s order.
const TABS: [TabSpec; 4] = [
    TabSpec {
        label: "My issues",
        key: "my-issues",
        empty: "No issues assigned to you",
        list: ListTab::MyIssues,
    },
    TabSpec {
        label: "Active",
        key: "active",
        empty: "No active issues",
        list: ListTab::Active,
    },
    TabSpec {
        label: "Backlog",
        key: "backlog",
        empty: "No issues in the backlog",
        list: ListTab::Backlog,
    },
    TabSpec {
        label: "All issues",
        key: "all",
        empty: "No issues",
        list: ListTab::All,
    },
];

impl Tab {
    pub const ALL: [Tab; 4] = [Tab::MyIssues, Tab::Active, Tab::Backlog, Tab::All];

    pub fn spec(self) -> TabSpec {
        TABS[self as usize]
    }

    pub fn key(self) -> &'static str {
        self.spec().key
    }

    pub fn from_key(key: &str) -> Option<Tab> {
        Tab::ALL.into_iter().find(|tab| tab.key() == key)
    }
}

/// Show sub-issues beneath their parents, or hide them in the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum SubIssues {
    #[default]
    Hidden,
    Nested,
}

impl SubIssues {
    pub fn toggled(self) -> SubIssues {
        match self {
            SubIssues::Hidden => SubIssues::Nested,
            SubIssues::Nested => SubIssues::Hidden,
        }
    }

    pub fn action(self) -> &'static str {
        match self {
            SubIssues::Hidden => "Show sub-issues",
            SubIssues::Nested => "Hide sub-issues",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            SubIssues::Hidden => "hidden",
            SubIssues::Nested => "nested",
        }
    }

    pub fn from_key(key: &str) -> SubIssues {
        match key {
            "flat" | "nested" => SubIssues::Nested,
            _ => SubIssues::Hidden,
        }
    }
}

/// The project the list reads: one project's key, or every project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectScope {
    Project(String),
    AllProjects,
}

impl ProjectScope {
    /// The value stored in the `issues.project` preference.
    pub fn key(&self) -> &str {
        match self {
            ProjectScope::Project(key) => key,
            ProjectScope::AllProjects => ALL_PROJECTS_KEY,
        }
    }

    pub fn from_key(key: &str) -> ProjectScope {
        match key {
            ALL_PROJECTS_KEY => ProjectScope::AllProjects,
            key => ProjectScope::Project(key.to_owned()),
        }
    }
}

const ALL_PROJECTS_KEY: &str = "*";

/// Prefer the only active project; otherwise show all projects.
pub(crate) fn default_project(projects: &[Project]) -> ProjectScope {
    let mut active = projects
        .iter()
        .filter(|project| project.archived_at.is_none());
    match (active.next(), active.next()) {
        (Some(only), None) => ProjectScope::Project(only.key.clone()),
        _ => ProjectScope::AllProjects,
    }
}

/// Preserve a saved active project, including while projects are loading.
pub fn chosen_project(saved: Option<ProjectScope>, projects: &[Project]) -> ProjectScope {
    match saved {
        Some(ProjectScope::AllProjects) => ProjectScope::AllProjects,
        Some(ProjectScope::Project(key))
            if projects.is_empty()
                || projects
                    .iter()
                    .any(|project| project.key == key && project.archived_at.is_none()) =>
        {
            ProjectScope::Project(key)
        }
        _ => default_project(projects),
    }
}

/// Subspace API's workflow state types, as the list groups and glyphs read them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StateKind {
    Triage,
    Backlog,
    Unstarted,
    Started,
    Completed,
    Canceled,
    Duplicate,
    Other,
}

impl StateKind {
    pub fn parse(kind: &str) -> StateKind {
        match kind {
            "triage" => StateKind::Triage,
            "backlog" => StateKind::Backlog,
            "unstarted" => StateKind::Unstarted,
            "started" => StateKind::Started,
            "completed" => StateKind::Completed,
            "canceled" | "cancelled" => StateKind::Canceled,
            "duplicate" => StateKind::Duplicate,
            _ => StateKind::Other,
        }
    }

    /// Done, Cancelled and Duplicate groups start folded, and their rows
    /// are read when they are unfolded.
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            StateKind::Completed | StateKind::Canceled | StateKind::Duplicate
        )
    }

    /// A group's name when the list is grouped by state type, for All
    /// projects, and no workflow names it.
    pub(crate) fn label(self) -> &'static str {
        STATE_LABELS[self as usize]
    }
}

/// [`StateKind`]'s names, in its order, as Subspace API's default workflow names them.
const STATE_LABELS: [&str; 8] = [
    "Triage",
    "Backlog",
    "Todo",
    "In Progress",
    "Done",
    "Cancelled",
    "Duplicate",
    "Other",
];

/// Subspace API's issue priorities: 0 none, then urgent to low.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IssuePriority {
    None,
    Urgent,
    High,
    Medium,
    Low,
}

impl IssuePriority {
    pub fn from_value(value: i32) -> IssuePriority {
        match value {
            1 => IssuePriority::Urgent,
            2 => IssuePriority::High,
            3 => IssuePriority::Medium,
            4 => IssuePriority::Low,
            _ => IssuePriority::None,
        }
    }

    /// How a priority reads. The views add its glyph and tone; the glyph is
    /// never the only way to read it, as the row's accessible name says the name.
    pub fn label(self) -> &'static str {
        PRIORITY_LABELS[self as usize]
    }
}

/// [`IssuePriority`]'s names, in its order.
const PRIORITY_LABELS: [&str; 5] = ["No priority", "Urgent", "High", "Medium", "Low"];

#[cfg(test)]
#[path = "tests/model.rs"]
mod tests;
