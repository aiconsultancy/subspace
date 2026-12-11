//! Validated payloads for proposing or editing a decision.

use serde::Serialize;
use serde_json::Value;

use crate::model::DecisionEvidenceKind;

use super::super::{
    DecisionWriteError, EXCERPT_LIMIT, ISSUE_LIMIT, REFERENCE_LIMIT, TEXT_LIMIT, invalid_line,
    invalid_text,
};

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
    pub(super) fn body(&self) -> Result<Value, DecisionWriteError> {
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
