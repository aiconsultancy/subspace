//! Versioned decisions written from the Decisions Space.

use serde_json::{Value, json};
use ureq::http::StatusCode;

use crate::{Backend, Client, model::DecisionDetail, transport};

use super::DecisionWriteError;

mod payload;
mod review;
pub use payload::{DecisionAttribution, DecisionChanges};
pub use review::DecisionReview;

const REJECTION_REASON_LIMIT: usize = 1_000;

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
        match self.backend {
            Backend::Nett => self.resolve_nett_decision(id, version, irc_reference, body),
            Backend::Subspace => {
                self.write_decision(&["decisions", id, "status"], &body, StatusCode::OK)
            }
        }
    }

    fn resolve_nett_decision(
        &self,
        id: &str,
        version: u32,
        irc_reference: Option<&str>,
        mut body: Value,
    ) -> Result<DecisionDetail, DecisionWriteError> {
        let accepting = body["status"] == "accepted";
        let structured = body["selectedOptionId"].is_string();
        if !(accepting && structured) {
            if irc_reference.is_some() {
                return Err(DecisionWriteError::Unsupported);
            }
            self.require_nett_lifecycle()?;
        }
        if body["status"] == "rejected" {
            rejection_reason(&mut body)?;
        }
        if accepting && !structured {
            self.add_acceptance_fields(id, version, &mut body)?;
        }
        self.send_nett_answer(id, &body, false)
    }

    fn add_acceptance_fields(
        &self,
        id: &str,
        version: u32,
        body: &mut Value,
    ) -> Result<(), DecisionWriteError> {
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
            body["supersedesVersion"] = json!(target.version.ok_or(DecisionWriteError::Conflict)?);
        }
        Ok(())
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

    pub(super) fn write_decision(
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

fn rejection_reason(body: &mut Value) -> Result<(), DecisionWriteError> {
    let Some(reason) = body
        .as_object_mut()
        .and_then(|object| object.remove("answerNotes"))
    else {
        return Ok(());
    };
    if reason.as_str().is_none_or(|value| {
        value.encode_utf16().count() > REJECTION_REASON_LIMIT
            || value
                .chars()
                .any(|character| character.is_control() && !matches!(character, '\r' | '\n' | '\t'))
    }) {
        return Err(DecisionWriteError::Invalid);
    }
    body["rejectionReason"] = reason;
    Ok(())
}
