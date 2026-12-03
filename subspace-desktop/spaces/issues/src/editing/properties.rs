//! Sparse selections. Names stay in the view; only IDs go to Subspace API.
use crate::model::{IssuePriority, StateKind};
use std::collections::HashMap;
use subspace_api_client::{
    issue_writes::{IssueChanges, IssueChoice},
    model::{IssueDetail, Project},
};
mod field;
mod labels;
mod write;
pub(crate) use field::Field;
use labels::{keep_edits, same_ids, toggle};
use write::property;

#[derive(Default)]
pub(super) struct Properties {
    basis: HashMap<Field, Vec<IssueChoice>>,
    edits: HashMap<Field, Vec<IssueChoice>>,
}
impl Properties {
    pub(super) fn new(projects: &[Project], project: &str, detail: Option<&IssueDetail>) -> Self {
        let mut result = Self::default();
        result.install_baseline(projects, project, detail);
        result
    }
    pub(super) fn install_baseline(
        &mut self,
        projects: &[Project],
        project: &str,
        detail: Option<&IssueDetail>,
    ) {
        let previous_milestone = self.basis.remove(&Field::Milestone).unwrap_or_default();
        let previous_labels = self.basis.remove(&Field::Labels).unwrap_or_default();
        self.basis.clear();
        self.basis.insert(
            Field::Project,
            projects
                .iter()
                .filter(|p| p.id == project)
                .map(project_choice)
                .collect(),
        );
        self.basis
            .insert(Field::Type, vec![IssueChoice::new("issue", "Issue")]);
        if let Some(detail) = detail {
            self.issue_baseline(detail);
        }
        if let Some(previous) = previous_milestone.first()
            && self
                .basis
                .get(&Field::Milestone)
                .and_then(|values| values.first())
                .is_some_and(|current| current.id() == previous.id())
        {
            self.name_milestone(previous.name());
        }
        keep_edits(
            &previous_labels,
            self.basis.get(&Field::Labels).map_or(&[], Vec::as_slice),
            &mut self.edits,
        );
    }
    fn issue_baseline(&mut self, issue: &IssueDetail) {
        let f = &issue.fields;
        self.planning_baseline(issue);
        self.basis.extend(
            f.ready_for_agents
                .map(|ready| (Field::ReadyForAgents, vec![ready_for_agents_choice(ready)])),
        );
        self.basis.extend([
            (
                Field::State,
                vec![IssueChoice::workflow_state(
                    &f.state.id,
                    &f.state.name,
                    &f.state.kind,
                )],
            ),
            (Field::Priority, vec![priority_choice(f.priority)]),
            (
                Field::Owner,
                f.owner
                    .as_ref()
                    .map(|p| IssueChoice::new(&p.user_id, p.fact_label()))
                    .into_iter()
                    .collect(),
            ),
            (
                Field::Assignee,
                f.assignee
                    .as_ref()
                    .map(|p| IssueChoice::new(&p.user_id, &p.display_name))
                    .into_iter()
                    .collect(),
            ),
            (
                Field::Labels,
                f.labels
                    .iter()
                    .map(|l| IssueChoice::new(&l.id, &l.name))
                    .collect(),
            ),
            (
                Field::Estimate,
                f.estimate
                    .map(|v| IssueChoice::new(v.to_string(), v.to_string()))
                    .into_iter()
                    .collect(),
            ),
            (
                Field::Type,
                vec![IssueChoice::new(
                    &f.kind,
                    if f.kind == "tracker" {
                        "Tracker"
                    } else {
                        "Issue"
                    },
                )],
            ),
        ]);
    }
    fn planning_baseline(&mut self, issue: &IssueDetail) {
        let f = &issue.fields;
        self.basis.extend([
            (
                Field::Milestone,
                f.milestone_id
                    .as_ref()
                    .map(|id| IssueChoice::new(id, "Current milestone"))
                    .into_iter()
                    .collect(),
            ),
            (
                Field::Cycle,
                f.cycle
                    .as_ref()
                    .map(|c| IssueChoice::new(&c.id, format!("Cycle {} · {}", c.number, c.state)))
                    .or_else(|| {
                        f.cycle_id
                            .as_ref()
                            .map(|id| IssueChoice::new(id, "Current cycle"))
                    })
                    .into_iter()
                    .collect(),
            ),
        ]);
    }
    pub(super) fn name_milestone(&mut self, name: &str) {
        if let Some(choice) = self
            .basis
            .get_mut(&Field::Milestone)
            .and_then(|values| values.first_mut())
        {
            *choice = IssueChoice::new(choice.id(), name);
        }
    }
    pub(super) fn selected(&self, field: Field) -> &[IssueChoice] {
        self.staged(field)
            .or_else(|| self.basis.get(&field).map(Vec::as_slice))
            .unwrap_or_default()
    }
    pub(super) fn id(&self, field: Field) -> Option<&str> {
        self.selected(field).first().map(IssueChoice::id)
    }
    pub(super) fn tracker(&self) -> bool {
        self.id(Field::Type) == Some("tracker")
    }
    pub(super) fn ready_for_agents_supported(&self) -> bool {
        self.basis.contains_key(&Field::ReadyForAgents)
    }
    pub(super) fn ready_for_agents_reason(&self) -> Option<&'static str> {
        let state_kind = self
            .selected(Field::State)
            .first()
            .and_then(IssueChoice::state_kind);
        ready_for_agents_reason(
            self.tracker(),
            self.id(Field::Assignee).is_some(),
            state_kind,
        )
    }
    pub(super) fn pick(&mut self, field: Field, choice: Option<IssueChoice>) {
        let selection = if field == Field::Labels {
            toggle(self.selected(field), choice)
        } else {
            choice.into_iter().collect()
        };
        if field == Field::Type && !same_ids(&selection, self.selected(field)) {
            self.edits.remove(&Field::State);
        }
        if field == Field::Project && !same_ids(&selection, self.selected(field)) {
            self.edits.remove(&Field::State);
            self.edits.remove(&Field::Estimate);
            self.edits.remove(&Field::Milestone);
            self.edits.remove(&Field::Cycle);
        }
        // Reselecting a tracker value can still change its children.
        let can_apply_to_children = self.can_move_tracker_children()
            && matches!(field, Field::Assignee | Field::State)
            && !selection.is_empty();
        if !can_apply_to_children
            && same_ids(
                &selection,
                self.basis.get(&field).map_or(&[], Vec::as_slice),
            )
        {
            self.edits.remove(&field);
        } else {
            self.edits.insert(field, selection);
        }
    }

    pub(super) fn install(&self, changes: &mut IssueChanges) {
        for (&field, values) in &self.edits {
            // Keep the draft selection available if a pending edit restores eligibility.
            if field == Field::ReadyForAgents && self.ready_for_agents_reason().is_some() {
                continue;
            }
            if self.tracker()
                && (matches!(field, Field::Estimate | Field::Cycle)
                    || field == Field::State && !self.can_move_tracker_children())
            {
                continue;
            }
            if let Some(property) = property(field, values) {
                changes.set(property);
            }
        }
    }
    pub(super) fn can_move_tracker_children(&self) -> bool {
        let previous = self.basis.get(&Field::Type).and_then(|kinds| kinds.first());
        !crate::pickers::teams()
            && self.tracker()
            && previous.map(IssueChoice::id) == Some("tracker")
    }

    pub(super) fn staged(&self, field: Field) -> Option<&[IssueChoice]> {
        self.edits.get(&field).map(Vec::as_slice)
    }
    pub(super) fn has_edits(&self) -> bool {
        self.edits.keys().any(|&field| {
            field != Field::ReadyForAgents || self.ready_for_agents_reason().is_none()
        })
    }
}
pub(crate) fn ready_for_agents_reason(
    tracker: bool,
    assigned: bool,
    state_kind: Option<&str>,
) -> Option<&'static str> {
    if tracker {
        Some("Trackers cannot be marked ready for agents.")
    } else if assigned {
        Some("Remove the assignee before marking this issue ready for agents.")
    } else if state_kind.is_some_and(|kind| StateKind::parse(kind).is_terminal()) {
        Some("Reopen this issue before marking it ready for agents.")
    } else {
        None
    }
}

pub(super) fn ready_for_agents_choice(ready: bool) -> IssueChoice {
    IssueChoice::new(ready.to_string(), if ready { "Yes" } else { "No" })
}

pub(super) fn project_choice(project: &Project) -> IssueChoice {
    IssueChoice::new(&project.id, format!("{} · {}", project.key, project.name))
}
pub(super) fn priority_choice(value: i32) -> IssueChoice {
    IssueChoice::new(
        value.to_string(),
        IssuePriority::from_value(value).look().label,
    )
}

#[cfg(test)]
mod tests {
    use super::{Field, Properties};
    use serde_json::json;
    use subspace_api_client::{issue_writes::IssueChanges, model::IssueDetail};

    #[test]
    fn a_temporary_assignment_preserves_the_ready_flag_draft() {
        use super::{IssueChoice, ready_for_agents_choice};

        let mut value = crate::tests::offline::row("1", "Ready fixture");
        value["readyForAgents"] = json!(false);
        value["assignee"] = serde_json::Value::Null;
        value["todos"] = json!([]);
        let issue: IssueDetail = serde_json::from_value(value).unwrap();
        let mut properties = Properties::new(&[], "project-SUB", Some(&issue));
        properties.pick(Field::ReadyForAgents, Some(ready_for_agents_choice(true)));
        properties.pick(
            Field::Assignee,
            Some(IssueChoice::new("person", "Fixture person")),
        );

        let mut assigned = IssueChanges::default();
        properties.install(&mut assigned);
        assert_eq!(
            serde_json::to_value(assigned).unwrap(),
            json!({"assigneeId":"person"})
        );

        properties.pick(Field::Assignee, None);
        let mut unassigned = IssueChanges::default();
        properties.install(&mut unassigned);
        assert_eq!(
            serde_json::to_value(unassigned).unwrap(),
            json!({"readyForAgents":true})
        );
    }

    #[test]
    fn known_milestone_name_labels_the_baseline_without_changing_the_link() {
        let mut value = crate::tests::offline::row("1", "Planning fixture");
        value["milestoneId"] = json!("milestone-1");
        value["todos"] = json!([]);
        let issue: IssueDetail = serde_json::from_value(value).unwrap();
        let mut properties = Properties::new(&[], "project-SUB", Some(&issue));
        properties.name_milestone("First delivery");
        assert_eq!(
            properties.selected(Field::Milestone)[0].name(),
            "First delivery"
        );
        let mut changes = IssueChanges::default();
        properties.install(&mut changes);
        assert!(changes.is_empty());
        properties.install_baseline(&[], "project-SUB", Some(&issue));
        assert_eq!(
            properties.selected(Field::Milestone)[0].name(),
            "First delivery"
        );
        let mut other = issue;
        other.fields.milestone_id = Some("milestone-2".into());
        properties.install_baseline(&[], "project-SUB", Some(&other));
        assert_ne!(
            properties.selected(Field::Milestone)[0].name(),
            "First delivery"
        );
    }
}
