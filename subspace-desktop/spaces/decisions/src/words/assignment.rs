//! Assignment and reviewer labels shared by the decision list and inspector.

use super::{DecisionListItem, DecisionStatus};

pub(crate) fn reviewers(item: &DecisionListItem) -> Option<(&'static str, String)> {
    let people = item
        .required_approvers
        .as_ref()
        .filter(|people| !people.is_empty())?;
    let label = if item
        .approval_progress
        .as_ref()
        .is_some_and(|rule| rule.mode == "all")
    {
        "All must approve"
    } else {
        "Any can approve"
    };
    Some((
        label,
        people
            .iter()
            .map(|person| person.display_name.as_str())
            .collect::<Vec<_>>()
            .join(", "),
    ))
}

pub(crate) fn assignment(item: &DecisionListItem) -> Option<String> {
    if let Some((label, names)) = reviewers(item) {
        return Some(format!("{label}: {names}"));
    }
    if let Some(approver) = &item.required_approver {
        return Some(format!("Required approver: {}", approver.display_name));
    }
    if let Some(person) = &item.assignee {
        return Some(format!("Assigned to {}", person.display_name));
    }
    (item.status == DecisionStatus::Proposed
        && item.can_reassign.is_some()
        && item.assignee_id.is_none())
    .then(|| "Open to eligible people".to_owned())
}
