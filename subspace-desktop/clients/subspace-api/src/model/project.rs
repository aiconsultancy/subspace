//! The project catalogue and its effective access for the current account.

use super::WorkflowState;
use serde::Deserialize;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Project {
    pub id: String,
    pub key: String,
    pub name: String,
    pub default_state_id: String,
    pub initiative_id: Option<String>,
    pub archived_at: Option<String>,
    pub access: Option<ProjectAccess>,
    #[serde(skip)]
    pub states: Vec<WorkflowState>,
}

impl Project {
    pub fn can_edit_work(&self) -> bool {
        self.archived_at.is_none()
            && self
                .access
                .as_ref()
                .is_none_or(|access| access.can_edit_work)
    }

    pub fn directly_accessible(&self) -> bool {
        self.access.as_ref().is_some_and(ProjectAccess::is_direct)
    }
}

/// Effective permissions returned by the API for this one project.
#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ProjectAccess {
    #[serde(default)]
    pub can_edit_work: bool,
    #[serde(default)]
    pub can_manage_settings: bool,
    #[serde(default)]
    pub can_manage_members: bool,
    #[serde(default)]
    source: String,
}

impl ProjectAccess {
    pub fn is_direct(&self) -> bool {
        self.source == "direct"
    }
}

#[cfg(test)]
mod project_access_tests {
    use super::Project;
    use serde_json::{Value, json};

    fn project(archived_at: Value, access: Value) -> Project {
        serde_json::from_value(json!({
            "id": "project-fixture",
            "key": "FIX",
            "name": "Fixture project",
            "defaultStateId": "todo",
            "archivedAt": archived_at,
            "access": access,
        }))
        .unwrap()
    }

    #[test]
    fn project_write_access_follows_the_api_and_preserves_legacy_projects() {
        let direct_viewer = project(
            Value::Null,
            json!({
                "source": "direct", "canEditWork": false, "canManageSettings": false
            }),
        );
        let direct_contributor = project(
            Value::Null,
            json!({
                "source": "direct", "canEditWork": true, "canManageSettings": false
            }),
        );

        assert!(direct_viewer.directly_accessible());
        assert!(!direct_viewer.can_edit_work());
        assert!(direct_contributor.can_edit_work());
        assert!(project(Value::Null, Value::Null).can_edit_work());
        assert!(!project(json!("2026-01-01"), Value::Null).can_edit_work());
    }
}
