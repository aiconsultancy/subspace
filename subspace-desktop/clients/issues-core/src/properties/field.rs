use subspace_api_client::{issue_writes::ChoiceSource, model::Project};

use super::Properties;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Field {
    Project,
    State,
    Priority,
    Assignee,
    Labels,
    Estimate,
    Type,
    Milestone,
    Cycle,
    Owner,
    ReadyForAgents,
}
impl Field {
    pub const ALL: [Self; 11] = [
        Self::Project,
        Self::Type,
        Self::State,
        Self::Priority,
        Self::Owner,
        Self::Assignee,
        Self::ReadyForAgents,
        Self::Labels,
        Self::Estimate,
        Self::Milestone,
        Self::Cycle,
    ];

    /// The field's element id and its name. The views add the glyph.
    const FACTS: [(&'static str, &'static str); 11] = [
        ("issue-edit-project", "Project"),
        ("issue-edit-state", "State"),
        ("issue-edit-priority", "Priority"),
        ("issue-edit-assignee", "Assignee"),
        ("issue-edit-labels", "Labels"),
        ("issue-edit-estimate", "Estimate"),
        ("issue-edit-type", "Type"),
        ("issue-edit-milestone", "Milestone"),
        ("issue-edit-cycle", "Cycle"),
        ("issue-edit-owner", "Owner"),
        ("issue-edit-ready-for-agents", "Ready for agents"),
    ];

    pub fn id(self) -> &'static str {
        Self::FACTS[self as usize].0
    }

    pub fn label(self) -> &'static str {
        Self::FACTS[self as usize].1
    }

    pub fn empty_name(self) -> &'static str {
        const NAMES: [&str; 11] = [
            "Choose project",
            "Project default",
            "None",
            "Unassigned",
            "No labels",
            "No estimate",
            "Issue",
            "No milestone",
            "No cycle",
            "No owner",
            "No",
        ];
        NAMES[self as usize]
    }

    pub fn source(self, values: &Properties, projects: &[Project]) -> Option<ChoiceSource> {
        let key = projects
            .iter()
            .find(|p| Some(p.id.as_str()) == values.id(Self::Project))
            .map(|p| p.key.clone());
        match self {
            Self::State if values.tracker() => key.map(ChoiceSource::TrackerStates),
            Self::State => key.map(ChoiceSource::States),
            Self::Assignee | Self::Owner => Some(ChoiceSource::Assignees),
            Self::Labels => Some(ChoiceSource::Labels),
            Self::Estimate => key.map(ChoiceSource::Estimates),
            Self::Milestone => key.map(ChoiceSource::Milestones),
            Self::Cycle => key.map(ChoiceSource::Cycles),
            _ => None,
        }
    }

    pub fn can_clear(self) -> bool {
        matches!(
            self,
            Self::Assignee | Self::Estimate | Self::Milestone | Self::Cycle
        )
    }
}
