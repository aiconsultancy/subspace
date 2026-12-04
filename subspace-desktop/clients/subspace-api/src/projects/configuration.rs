//! Project approval, ownership and workflow settings requests.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use ureq::http::StatusCode;

use crate::{Backend, Client, Error, transport};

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
    pub human_approval_rules: Option<BTreeMap<String, HumanApprovalRule>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review_requirements: Option<ReviewRequirements>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lead_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initiative_id: Option<Option<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HumanApprovalRule {
    pub mode: String,
    pub approvers: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_version: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectApprovalSettings {
    pub version: u32,
    pub can_manage: bool,
    pub approval_candidates: Vec<ProjectApprovalCandidate>,
    pub approval_policy: NettApprovalPolicy,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NettApprovalPolicy {
    pub human_approval_type_ids: Vec<String>,
    pub human_approval_approvers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub human_approval_rules: Option<BTreeMap<String, HumanApprovalRule>>,
    pub kinds: ReviewRequirements,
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
        let mut body = json!(fields);
        if body.as_object().is_some_and(|fields| fields.len() == 1) {
            return Ok(());
        }
        let nett = self.service() == Backend::Nett
            && (fields.required_human_approval_types.is_some()
                || fields.human_approval_approvers.is_some()
                || fields.human_approval_rules.is_some()
                || fields.review_requirements.is_some());
        if nett {
            let settings = self.nett_project_approval_settings(id)?;
            if settings.version != fields.version {
                return Err(PlanningWriteError::Conflict);
            }
            if !settings.can_manage {
                return Err(Error::Forbidden.into());
            }
            let mut policy = settings.approval_policy;
            let (_, ids) = self.nett_approval_document_types()?;
            if let Some(types) = &fields.required_human_approval_types {
                policy.human_approval_type_ids =
                    types.iter().map(|key| wire_type(key, &ids)).collect();
            }
            if let Some(approvers) = &fields.human_approval_approvers {
                policy.human_approval_approvers = approvers
                    .iter()
                    .map(|(key, value)| (wire_type(key, &ids), value.clone()))
                    .collect();
            }
            if let Some(rules) = &fields.human_approval_rules {
                policy.human_approval_rules = Some(
                    rules
                        .iter()
                        .map(|(key, rule)| (wire_type(key, &ids), rule.clone()))
                        .collect(),
                );
            }
            if let Some(kinds) = &fields.review_requirements {
                policy.kinds = kinds.clone();
            }
            policy
                .human_approval_approvers
                .retain(|key, _| policy.human_approval_type_ids.contains(key));
            let payload = body.as_object_mut().ok_or(PlanningWriteError::Invalid)?;
            for key in [
                "requiredHumanApprovalTypes",
                "humanApprovalApprovers",
                "humanApprovalRules",
                "reviewRequirements",
            ] {
                payload.remove(key);
            }
            payload.insert("approvalPolicy".into(), json!(policy));
        }
        let response = transport::put_json(self, &url, &body, transport::READ_TIMEOUT)
            .map_err(|_| PlanningWriteError::Unconfirmed)?;
        self.current()?;
        write_result(&response, StatusCode::OK)?;
        if let Some(rules) = &fields.human_approval_rules {
            let (actual, expected) = if nett {
                let latest = self.nett_project_approval_settings_uncached(id)?;
                let expected = body["approvalPolicy"]["humanApprovalRules"].clone();
                (latest.approval_policy.human_approval_rules, expected)
            } else {
                let value: Value =
                    transport::read_json(response).map_err(|_| PlanningWriteError::Unconfirmed)?;
                let actual = value
                    .get("humanApprovalRules")
                    .and_then(|value| serde_json::from_value(value.clone()).ok());
                (actual, json!(rules))
            };
            let expected = if nett {
                serde_json::from_value(expected).map_err(|_| PlanningWriteError::Unconfirmed)?
            } else {
                rules.clone()
            };
            if !actual.is_some_and(|actual| same_rules(&actual, &expected)) {
                return Err(PlanningWriteError::Unconfirmed);
            }
        }
        Ok(())
    }

    pub fn nett_project_approval_settings(
        &self,
        id: &str,
    ) -> Result<ProjectApprovalSettings, Error> {
        self.get(&["projects", id, "approval-policy"], &[])
    }

    fn nett_project_approval_settings_uncached(
        &self,
        id: &str,
    ) -> Result<ProjectApprovalSettings, Error> {
        let path = self.endpoint(&["projects", id, "approval-policy"], &[])?;
        let result = transport::get(&self.agent, &path, self.access_jwt.as_ref())?;
        self.current()?;
        Ok(result)
    }

    pub fn nett_approval_document_types(
        &self,
    ) -> Result<
        (
            Vec<crate::documents::DocumentType>,
            BTreeMap<String, String>,
        ),
        Error,
    > {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Type {
            id: String,
            code: String,
            custom_subtype_id: Option<String>,
            name: String,
            is_active: bool,
        }

        let rows: Vec<Type> = self.planning_pages(
            &["issue-document-types"],
            &[("includeRetired".into(), "true".into())],
        )?;
        let mut ids = BTreeMap::new();
        let types = rows
            .into_iter()
            .map(|row| {
                let key = match (row.custom_subtype_id.is_none(), row.code.as_str()) {
                    (true, "specification") => "spec".into(),
                    (true, "design" | "general" | "requirements") => row.code,
                    _ => row.id.clone(),
                };
                ids.insert(key.clone(), row.id);
                crate::documents::DocumentType {
                    id: key,
                    name: row.name,
                    is_active: row.is_active,
                }
            })
            .collect();
        Ok((types, ids))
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

fn wire_type(key: &str, ids: &BTreeMap<String, String>) -> String {
    ids.get(key).map_or_else(|| key.to_owned(), Clone::clone)
}

fn same_rules(
    actual: &BTreeMap<String, HumanApprovalRule>,
    expected: &BTreeMap<String, HumanApprovalRule>,
) -> bool {
    actual.len() == expected.len()
        && expected.iter().all(|(key, rule)| {
            actual.get(key).is_some_and(|stored| {
                stored.mode == rule.mode
                    && stored.approvers.len() == rule.approvers.len()
                    && rule
                        .approvers
                        .iter()
                        .all(|id| stored.approvers.contains(id))
            })
        })
}
