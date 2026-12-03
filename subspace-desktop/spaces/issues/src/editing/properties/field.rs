use subspace_api_client::{issue_writes::ChoiceSource, model::Project};
use subspace_framework::lucide::{IconName, SvgIcon};

use super::Properties;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) enum Field {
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
    pub(in crate::editing) const ALL: [Self; 11] = [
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
    pub(in crate::editing) fn facts(self) -> (&'static str, &'static str, SvgIcon) {
        const FACTS: [(&str, &str, SvgIcon); 11] = [
            ("issue-edit-project", "Project", IconName::Folder),
            ("issue-edit-state", "State", IconName::CircleDot),
            ("issue-edit-priority", "Priority", IconName::SignalHigh),
            ("issue-edit-assignee", "Assignee", IconName::UserRound),
            ("issue-edit-labels", "Labels", IconName::Tags),
            ("issue-edit-estimate", "Estimate", IconName::Gauge),
            ("issue-edit-type", "Type", IconName::Layers),
            ("issue-edit-milestone", "Milestone", IconName::Flag),
            ("issue-edit-cycle", "Cycle", IconName::Calendar),
            ("issue-edit-owner", "Owner", IconName::Shield),
            (
                "issue-edit-ready-for-agents",
                "Ready for agents",
                IconName::Flag,
            ),
        ];
        FACTS[self as usize]
    }

    pub(in crate::editing) fn empty_name(self) -> &'static str {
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

    pub(in crate::editing) fn source(
        self,
        values: &Properties,
        projects: &[Project],
    ) -> Option<ChoiceSource> {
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
    pub(in crate::editing) fn can_clear(self) -> bool {
        matches!(
            self,
            Self::Assignee | Self::Estimate | Self::Milestone | Self::Cycle
        )
    }
}
