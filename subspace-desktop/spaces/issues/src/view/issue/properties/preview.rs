use super::{LinkedNames, facts, grid, panel, value};
use crate::{Issues, peek::SelectionRead};
use gpui_kit::{AnyElement, Context, ParentElement as _};
use subspace_api_client::model::{IssueFields, Project};
use subspace_framework::dashboard::Tokens;

/// Display list fields and supplement them with names for the linked records.
pub(in crate::view) fn render(
    fields: &IssueFields,
    projects: &[Project],
    read: Option<&SelectionRead>,
    tokens: &Tokens,
    cx: &Context<Issues>,
) -> AnyElement {
    let preview = read.and_then(|read| read.result.as_ref());
    let names = LinkedNames {
        parent: preview
            .and_then(|preview| preview.detail.parent.as_ref())
            .filter(|parent| fields.parent_id.as_deref() == Some(parent.id.as_str()))
            .map(|parent| parent.identifier.as_str()),
        milestone: preview
            .filter(|preview| {
                preview.detail.fields.milestone_id == fields.milestone_id
                    && preview.detail.fields.project_id == fields.project_id
            })
            .and_then(|preview| preview.milestone.as_deref()),
        loading: read.is_some_and(|read| read.loading),
    };
    grid(facts(fields, projects, &names).into_iter().map(|fact| {
        let value = value(&fact, fields, names.parent.is_some(), tokens, cx);
        panel::fact_row(fact.label, fact.value, "property", tokens).child(value)
    }))
}
