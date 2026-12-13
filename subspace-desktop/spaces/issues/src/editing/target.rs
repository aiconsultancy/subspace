use crate::{Issues, model::ProjectScope};
use subspace_api_client::{hub::IssueStatus, model::IssueDetail};

pub(super) struct NewSubissue {
    pub(super) id: String,
    pub(super) identifier: String,
}

pub(super) fn editable_detail(issues: &Issues) -> Option<&IssueDetail> {
    let open = issues.issue_view.snapshot.as_ref()?;
    (*open.status() == IssueStatus::Loaded)
        .then(|| writable_detail(issues))
        .flatten()
}

pub(super) fn writable_detail(issues: &Issues) -> Option<&IssueDetail> {
    let detail = issues.issue_view.snapshot.as_ref()?.detail()?;
    (detail.fields.archived_at.is_none()
        && issues
            .projects
            .iter()
            .any(|project| project.id == detail.fields.project_id && project.can_edit_work()))
    .then_some(detail)
}

pub(super) fn chosen_project(issues: &Issues) -> Option<String> {
    issues
        .projects
        .iter()
        .find(|project| {
            project.can_edit_work()
                && match &issues.project {
                    ProjectScope::Project(key) => project.key == *key,
                    ProjectScope::AllProjects => crate::initiative::project_in_scope(
                        issues,
                        &ProjectScope::Project(project.key.clone()),
                    ),
                }
        })
        .map(|project| project.id.clone())
}
