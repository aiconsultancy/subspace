//! Planning project fields returned by the API.

use super::{CycleSettings, HumanApprovalRule};
use crate::model::ProjectAccess;
use serde::Deserialize;

#[derive(Clone, Default, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PlanningProject {
    pub id: String,
    pub key: Option<String>,
    pub name: String,
    pub lead_name: Option<String>,
    pub lead_id: Option<String>,
    pub status: String,
    pub health: Option<String>,
    pub priority: u8,
    pub start_date: Option<String>,
    pub target_date: Option<String>,
    pub description: Option<String>,
    pub archived: bool,
    pub initiative_id: Option<String>,
    pub initiative: Option<ProjectInitiative>,
    pub version: Option<u32>,
    pub require_frontend_design_approval: Option<bool>,
    pub required_human_approval_types: Option<Vec<String>>,
    pub human_approval_approvers: Option<std::collections::BTreeMap<String, String>>,
    pub human_approval_rule_modes: Option<Vec<String>>,
    pub human_approval_rules: Option<std::collections::BTreeMap<String, HumanApprovalRule>>,
    pub estimate_scale: Option<String>,
    pub cycle_settings: Option<CycleSettings>,
    pub access: Option<ProjectAccess>,
}

impl PlanningProject {
    pub fn can_edit_work(&self) -> bool {
        !self.archived
            && self
                .access
                .as_ref()
                .is_none_or(|access| access.can_edit_work)
    }

    pub fn can_manage_settings(&self) -> bool {
        !self.archived
            && self
                .access
                .as_ref()
                .is_none_or(|access| access.can_manage_settings)
    }

    pub fn directly_accessible(&self) -> bool {
        self.access.as_ref().is_some_and(ProjectAccess::is_direct)
    }
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
pub struct ProjectInitiative {
    pub name: String,
}
