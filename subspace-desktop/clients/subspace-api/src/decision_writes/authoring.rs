//! Versioned decisions written from the Decisions Space.

use serde::Serialize;
use serde_json::{Value, json};
use ureq::http::StatusCode;

use crate::{
    Backend, Client,
    model::{DecisionDetail, DecisionEvidenceKind},
    transport,
};

use super::{
    DecisionWriteError, EXCERPT_LIMIT, ISSUE_LIMIT, REFERENCE_LIMIT, TEXT_LIMIT, invalid_line,
    invalid_text,
};

mod review;
pub use review::DecisionReview;

const DATE_LENGTH: usize = "YYYY-MM-DD".len();

/// Fields editable on a proposed decision. An omitted field keeps its current
/// value. The replacement link can be kept, removed, or set to a different decision.
#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_on: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub implications: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alternatives: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue_ids: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supersedes_id: Option<Option<String>>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionAttribution {
    #[serde(skip_serializing_if = "Option::is_none")]
    made_by_type: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    made_by_user_id: Option<String>,
    evidence_kind: &'static str,
    evidence_reference: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    evidence_excerpt: Option<String>,
}

impl DecisionAttribution {
    /// Leave the maker to the server for one's own decision. An attributed
    /// decision identifies a human maker and includes their supporting evidence.
    pub fn new(
        human_maker: Option<String>,
        kind: crate::model::DecisionEvidenceKind,
        reference: String,
        excerpt: Option<String>,
    ) -> Result<Self, DecisionWriteError> {
        let evidence_kind = match kind {
            DecisionEvidenceKind::IrcMessage => "ircMessage",
            DecisionEvidenceKind::TeamsMessage => "teamsMessage",
            DecisionEvidenceKind::SubspaceComment => "subspaceComment",
            DecisionEvidenceKind::DocumentOrUrl => "documentOrUrl",
            DecisionEvidenceKind::Meeting => "meeting",
            DecisionEvidenceKind::Other => return Err(DecisionWriteError::Evidence),
        };
        if invalid_text(&reference, REFERENCE_LIMIT)
            || excerpt
                .as_deref()
                .is_some_and(|text| invalid_text(text, EXCERPT_LIMIT))
        {
            return Err(DecisionWriteError::Evidence);
        }
        Ok(Self {
            made_by_type: human_maker.as_ref().map(|_| "human"),
            made_by_user_id: human_maker,
            evidence_kind,
            evidence_reference: reference,
            evidence_excerpt: excerpt,
        })
    }
}

impl DecisionChanges {
    fn body(&self) -> Result<Value, DecisionWriteError> {
        if self.decided_on.as_deref().is_some_and(|date| {
            date.len() != DATE_LENGTH
                || chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err()
        }) {
            return Err(DecisionWriteError::Date);
        }
        if self.title.as_deref().is_some_and(invalid_line)
            || self
                .issue_ids
                .as_ref()
                .is_some_and(|issues| issues.len() > ISSUE_LIMIT)
        {
            return Err(DecisionWriteError::Invalid);
        }
        if self
            .decision
            .as_deref()
            .is_some_and(|text| invalid_text(text, TEXT_LIMIT))
            || [
                &self.context,
                &self.why,
                &self.implications,
                &self.alternatives,
            ]
            .into_iter()
            .flatten()
            .any(|text| text.contains('\0') || text.encode_utf16().count() > TEXT_LIMIT)
        {
            return Err(DecisionWriteError::Text);
        }
        serde_json::to_value(self).map_err(|_| DecisionWriteError::NotSent)
    }
}

// qual:allow(coupling, oi) reason: "The versioned write boundary encodes the API payload and decodes one response."
impl Client {
    pub fn propose_decision(
        &self,
        project: &str,
        changes: &DecisionChanges,
        attribution: Option<&DecisionAttribution>,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        let mut body = changes.body()?;
        body["projectId"] = json!(project);
        if let Some(attribution) = attribution {
            let Value::Object(fields) =
                serde_json::to_value(attribution).map_err(|_| DecisionWriteError::NotSent)?
            else {
                return Err(DecisionWriteError::NotSent);
            };
            body.as_object_mut()
                .ok_or(DecisionWriteError::NotSent)?
                .extend(fields);
        }
        self.write_decision(&["decisions"], &body, StatusCode::CREATED)
    }

    pub fn edit_decision(
        &self,
        id: &str,
        version: u32,
        changes: &DecisionChanges,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        let mut body = changes.body()?;
        body["version"] = json!(version);
        self.write_decision(&["decisions", id], &body, StatusCode::OK)
    }

    pub fn review_decision(
        &self,
        id: &str,
        version: u32,
        review: DecisionReview,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        self.resolve_decision(id, version, review, None, None)
    }

    pub fn review_document_approval(
        &self,
        id: &str,
        version: u32,
        review: DecisionReview,
        rule_version: Option<&str>,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        if self.backend == Backend::Subspace {
            return self.resolve_decision(id, version, review, None, rule_version);
        }
        let (choice, feedback) = match review {
            DecisionReview::Choose { id, .. } if id == "approve-document" => ("approve", None),
            DecisionReview::RequestChanges(ref notes) => (
                "request-changes",
                Some(
                    DecisionReview::valid_revision_notes(notes)
                        .ok_or(DecisionWriteError::Invalid)?,
                ),
            ),
            _ => return Err(DecisionWriteError::Invalid),
        };
        let body = json!({
            "version": version,
            "choice": choice,
            "feedback": feedback,
            "approvalRuleVersion": rule_version,
        });
        self.send_nett_answer(id, &body, true)
    }

    pub fn answer_irc_decision(
        &self,
        id: &str,
        version: u32,
        review: DecisionReview,
        reference: &str,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        self.resolve_decision(id, version, review, Some(reference), None)
    }

    fn resolve_decision(
        &self,
        id: &str,
        version: u32,
        review: DecisionReview,
        irc_reference: Option<&str>,
        rule_version: Option<&str>,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        if self.account_changed() {
            return Err(DecisionWriteError::SignIn);
        }
        if let DecisionReview::Reassign(assignee) = &review {
            if irc_reference.is_some() {
                return Err(DecisionWriteError::Invalid);
            }
            let body = json!({"version": version, "assigneeId": assignee});
            if self.backend == Backend::Nett {
                self.require_nett_lifecycle()?;
                return self.send_nett_answer(id, &body, false);
            }
            return self.write_decision(&["decisions", id], &body, StatusCode::OK);
        }
        if self.backend == Backend::Nett && matches!(&review, DecisionReview::RequestChanges(_)) {
            return Err(DecisionWriteError::Unsupported);
        }
        let mut body = review.status_body(version, irc_reference)?;
        if let Some(rule_version) = rule_version {
            body["approvalRuleVersion"] = json!(rule_version);
        }
        if self.backend == Backend::Nett {
            if body["status"] != "accepted" || !body["selectedOptionId"].is_string() {
                if irc_reference.is_some() {
                    return Err(DecisionWriteError::Unsupported);
                }
                self.require_nett_lifecycle()?;
            }
            if body["status"] == "rejected" {
                if let Some(reason) = body
                    .as_object_mut()
                    .and_then(|object| object.remove("answerNotes"))
                {
                    if reason.as_str().is_none_or(|value| {
                        value.encode_utf16().count() > 1_000
                            || value.chars().any(|character| {
                                character.is_control() && !matches!(character, '\r' | '\n' | '\t')
                            })
                    }) {
                        return Err(DecisionWriteError::Invalid);
                    }
                    body["rejectionReason"] = reason;
                }
            }
            if body["status"] == "accepted" && !body["selectedOptionId"].is_string() {
                let decision = self
                    .nett_decision(id)
                    .map_err(|_| DecisionWriteError::NotSent)?;
                if decision.version != Some(version) {
                    return Err(DecisionWriteError::Conflict);
                }
                body["decidedOn"] = json!(decision.decided_on);
                body["deciderIds"] = json!(
                    decision
                        .human_makers
                        .people()
                        .iter()
                        .map(|person| &person.user_id)
                        .collect::<Vec<_>>()
                );
                if let Some(predecessor) = &decision.supersedes_id {
                    let target = self
                        .nett_decision(predecessor)
                        .map_err(|_| DecisionWriteError::NotSent)?;
                    body["supersedesVersion"] =
                        json!(target.version.ok_or(DecisionWriteError::Conflict)?);
                }
            }
            return self.send_nett_answer(id, &body, false);
        }
        self.write_decision(&["decisions", id, "status"], &body, StatusCode::OK)
    }

    fn require_nett_lifecycle(&self) -> Result<(), DecisionWriteError> {
        self.nett_serves(crate::backend::Feature::DecisionLifecycle)
            .is_ok_and(|served| served)
            .then_some(())
            .ok_or(DecisionWriteError::Unsupported)
    }

    fn send_nett_answer(
        &self,
        id: &str,
        body: &Value,
        document: bool,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        self.current().map_err(|_| DecisionWriteError::SignIn)?;
        let path = if document {
            vec!["decisions", id, "document-approval"]
        } else {
            vec!["decisions", id]
        };
        let url = self
            .endpoint(&path, &[])
            .map_err(|_| DecisionWriteError::NotSent)?;
        let response = if document {
            transport::post_json(self, &url, body, transport::READ_TIMEOUT)
        } else {
            transport::put_json(self, &url, body, transport::READ_TIMEOUT)
        }
        .map_err(|_| DecisionWriteError::Unconfirmed)?;
        let _: Value =
            super::decode_response(self, response, StatusCode::OK, DecisionWriteError::Conflict)?;
        let read = self
            .endpoint(&["decisions", id], &[])
            .map_err(|_| DecisionWriteError::Unconfirmed)?;
        let value: Value = transport::get(&self.agent, &read, self.access_jwt.as_ref())
            .map_err(|_| DecisionWriteError::Unconfirmed)?;
        self.current().map_err(|_| DecisionWriteError::SignIn)?;
        serde_json::from_value(crate::nett::wire::decision(&value))
            .map_err(|_| DecisionWriteError::Unconfirmed)
    }

    fn write_decision(
        &self,
        path: &[&str],
        body: &Value,
        success: StatusCode,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        if self.backend != Backend::Subspace {
            return Err(DecisionWriteError::Unsupported);
        }
        let url = self
            .endpoint(path, &[])
            .map_err(|_| DecisionWriteError::NotSent)?;
        let response = if success == StatusCode::CREATED {
            transport::post_json(self, &url, body, transport::READ_TIMEOUT)
        } else {
            transport::put_json(self, &url, body, transport::READ_TIMEOUT)
        }
        .map_err(|_| DecisionWriteError::Unconfirmed)?;
        super::decode_response(self, response, success, DecisionWriteError::Conflict)
    }
}
