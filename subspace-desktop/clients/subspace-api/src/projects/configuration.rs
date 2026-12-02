//! Project approval, ownership and workflow settings requests.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ureq::http::StatusCode;

use crate::{Client, Error, transport};

use super::{PlanningProject, PlanningWriteError, write_result};

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CycleSettings {
    pub enabled: bool,
    pub length_weeks: u32,
    pub start_day: String,
    pub cycles_ahead: u32,
    pub carry_over: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkflowStateInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub is_default: bool,
}

pub enum WorkflowChange {
    States(Vec<WorkflowStateInput>),
    Estimates(String),
    Cycles(CycleSettings),
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectFields {
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_date: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_date: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_frontend_design_approval: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub required_human_approval_types: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub human_approval_approvers: Option<std::collections::BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_requirements: Option<ReviewRequirements>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lead_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initiative_id: Option<Option<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectApprovalCandidate {
    pub user_id: String,
    pub display_name: String,
}

#[derive(Clone, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct ReviewRequirements {
    pub design: Vec<ReviewerRequirement>,
    pub spec: Vec<ReviewerRequirement>,
    pub requirements: Vec<ReviewerRequirement>,
    pub general: Vec<ReviewerRequirement>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct ReviewerRequirement {
    pub model: String,
    pub reasoning: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLeadChoice {
    pub id: String,
    pub display_name: String,
    pub kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInitiativeChoice {
    pub id: String,
    pub name: String,
    pub status: String,
    pub archived: bool,
}

// qual:allow(coupling, oi) reason: "Project settings use the shared authenticated transport and versioned API payloads."
impl Client {
    pub fn change_project(
        &self,
        id: &str,
        fields: &ProjectFields,
    ) -> Result<(), PlanningWriteError> {
        self.current()?;
        let url = self.endpoint(&["projects", id], &[])?;
        let body = json!(fields);
        if body.as_object().is_some_and(|fields| fields.len() == 1) {
            return Ok(());
        }
        let response = transport::put_json(self, &url, &body, transport::READ_TIMEOUT)
            .map_err(|_| PlanningWriteError::Unconfirmed)?;
        self.current()?;
        write_result(&response, StatusCode::OK)
    }

    pub fn project_review_requirements(
        &self,
        id: &str,
    ) -> Result<(u32, ReviewRequirements), Error> {
        #[derive(Deserialize)]
        struct Response {
            version: u32,
            kinds: ReviewRequirements,
        }
        let value: Response = self.get(&["projects", id, "review-requirements"], &[])?;
        Ok((value.version, value.kinds))
    }

    pub fn project_approval_candidates(
        &self,
        id: &str,
    ) -> Result<Vec<ProjectApprovalCandidate>, Error> {
        #[derive(Deserialize)]
        struct Response {
            items: Vec<ProjectApprovalCandidate>,
        }
        let candidates: Response = self.get(&["projects", id, "human-approval-candidates"], &[])?;
        Ok(candidates.items)
    }

    pub fn project_lead_choices(&self) -> Result<Vec<ProjectLeadChoice>, Error> {
        self.planning_pages(&["users"], &[])
    }

    pub fn project_initiative_choices(&self) -> Result<Vec<ProjectInitiativeChoice>, Error> {
        self.planning_pages(&["initiatives"], &[])
    }

    pub fn planning_workflow_states(
        &self,
        id: &str,
    ) -> Result<Vec<crate::model::WorkflowState>, Error> {
        self.planning_pages(&["projects", id, "workflow-states"], &[])
    }

    pub fn preview_estimate_scale(&self, id: &str, scale: &str) -> Result<u32, Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Preview {
            issues_with_estimate: u32,
        }
        let preview: Preview = self.get(
            &["projects", id, "estimate-scale", "preview"],
            &[("scale".into(), scale.into())],
        )?;
        Ok(preview.issues_with_estimate)
    }

    pub fn change_workflow(
        &self,
        id: &str,
        version: u32,
        change: &WorkflowChange,
    ) -> Result<PlanningProject, PlanningWriteError> {
        let (part, payload) = match change {
            WorkflowChange::States(states) => (
                "workflow-states",
                json!({ "version": version, "states": states }),
            ),
            WorkflowChange::Estimates(scale) => (
                "estimate-scale",
                json!({ "version": version, "scale": scale }),
            ),
            WorkflowChange::Cycles(cycles) => (
                "cycle-settings",
                json!({
                    "version": version, "enabled": cycles.enabled, "lengthWeeks": cycles.length_weeks,
                    "startDay": cycles.start_day, "cyclesAhead": cycles.cycles_ahead, "carryOver": cycles.carry_over,
                }),
            ),
        };
        let path = self.endpoint(&["projects", id, part], &[])?;
        self.current()?;
        let response = transport::put_json(self, &path, &payload, transport::READ_TIMEOUT)
            .map_err(|_| PlanningWriteError::Unconfirmed)?;
        self.current()?;
        write_result(&response, StatusCode::OK)?;
        if matches!(change, WorkflowChange::States(_)) {
            return transport::read_json(response).map_err(|_| PlanningWriteError::Unconfirmed);
        }
        #[derive(Deserialize)]
        struct Details {
            project: PlanningProject,
        }
        let result: Details =
            transport::read_json(response).map_err(|_| PlanningWriteError::Unconfirmed)?;
        Ok(result.project)
    }

    pub fn create_planning_project(
        &self,
        key: &str,
        fields: &ProjectFields,
    ) -> Result<PlanningProject, PlanningWriteError> {
        let mut payload = json!(fields);
        if let Some(fields) = payload.as_object_mut() {
            fields.remove("version");
            fields.insert("key".into(), json!(key));
        }
        let response = self.project_post(&["projects"], &payload, StatusCode::CREATED)?;
        transport::read_json(response).map_err(|_| PlanningWriteError::Unconfirmed)
    }

    pub fn set_planning_project_archived(
        &self,
        id: &str,
        version: u32,
        archived: bool,
    ) -> Result<(), PlanningWriteError> {
        let action = if archived { "archive" } else { "unarchive" };
        self.project_post(
            &["projects", id, action],
            &json!({ "version": version }),
            StatusCode::OK,
        )?;
        Ok(())
    }

    fn project_post(
        &self,
        path: &[&str],
        payload: &Value,
        success: StatusCode,
    ) -> Result<ureq::http::Response<ureq::Body>, PlanningWriteError> {
        self.current()?;
        let url = self.endpoint(path, &[])?;
        let response = transport::post_json(self, &url, payload, transport::READ_TIMEOUT)
            .map_err(|_| PlanningWriteError::Unconfirmed)?;
        self.current()?;
        write_result(&response, success)?;
        Ok(response)
    }
}
