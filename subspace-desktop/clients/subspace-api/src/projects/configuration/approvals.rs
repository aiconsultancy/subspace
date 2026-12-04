//! Named approval policies and the NETT document type mapping.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{Client, Error, transport};

use super::{PlanningWriteError, ProjectFields};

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

impl ProjectFields {
    pub(super) fn has_approval_changes(&self) -> bool {
        self.required_human_approval_types.is_some()
            || self.human_approval_approvers.is_some()
            || self.human_approval_rules.is_some()
            || self.review_requirements.is_some()
    }
}

impl NettApprovalPolicy {
    fn apply_changes(&mut self, fields: &ProjectFields, ids: &BTreeMap<String, String>) {
        if let Some(types) = &fields.required_human_approval_types {
            self.human_approval_type_ids = types.iter().map(|key| wire_type(key, ids)).collect();
        }
        if let Some(approvers) = &fields.human_approval_approvers {
            self.human_approval_approvers = wire_map(approvers, ids);
        }
        if let Some(rules) = &fields.human_approval_rules {
            self.human_approval_rules = Some(wire_map(rules, ids));
        }
        if let Some(kinds) = &fields.review_requirements {
            self.kinds = kinds.clone();
        }
        self.human_approval_approvers
            .retain(|key, _| self.human_approval_type_ids.contains(key));
    }
}

// qual:allow(coupling, oi) reason: "Project approval settings use the shared authenticated transport and versioned API payloads."
impl Client {
    pub(super) fn prepare_nett_approval_settings(
        &self,
        id: &str,
        fields: &ProjectFields,
        body: &mut Value,
    ) -> Result<(), PlanningWriteError> {
        let settings = self.nett_project_approval_settings(id)?;
        if settings.version != fields.version {
            return Err(PlanningWriteError::Conflict);
        }
        if !settings.can_manage {
            return Err(Error::Forbidden.into());
        }
        let mut policy = settings.approval_policy;
        let (_, ids) = self.nett_approval_document_types()?;
        policy.apply_changes(fields, &ids);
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
        Ok(())
    }

    pub(super) fn confirm_approval_rules(
        &self,
        id: &str,
        fields: &ProjectFields,
        body: &Value,
        nett: bool,
        response: ureq::http::Response<ureq::Body>,
    ) -> Result<(), PlanningWriteError> {
        let Some(rules) = &fields.human_approval_rules else {
            return Ok(());
        };
        let (actual, expected) = if nett {
            let latest = self.nett_project_approval_settings_uncached(id)?;
            let expected = body["approvalPolicy"]["humanApprovalRules"].clone();
            let expected =
                serde_json::from_value(expected).map_err(|_| PlanningWriteError::Unconfirmed)?;
            (latest.approval_policy.human_approval_rules, expected)
        } else {
            let value: Value =
                transport::read_json(response).map_err(|_| PlanningWriteError::Unconfirmed)?;
            let actual = value
                .get("humanApprovalRules")
                .and_then(|value| serde_json::from_value(value.clone()).ok());
            (actual, rules.clone())
        };
        actual
            .filter(|actual| same_rules(actual, &expected))
            .map(|_| ())
            .ok_or(PlanningWriteError::Unconfirmed)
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
}

fn wire_map<T: Clone>(
    values: &BTreeMap<String, T>,
    ids: &BTreeMap<String, String>,
) -> BTreeMap<String, T> {
    values
        .iter()
        .map(|(key, value)| (wire_type(key, ids), value.clone()))
        .collect()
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
