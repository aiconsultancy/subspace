//! Read-only decision projections from the API's Decisions/Shared contract.
use chrono::{DateTime, Local, NaiveDate};
use serde::Deserialize;
use std::ops::Deref;

mod conversation;
mod kinds;
pub use conversation::{DecisionAnswer, DecisionAnswerChange, DecisionComment};
pub use kinds::{AgentRank, DecisionEvidenceKind, DecisionMakerType, DecisionStatus};

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionListItem {
    pub id: String,
    #[serde(default)]
    pub identifier: Option<String>,
    pub title: String,
    pub status: DecisionStatus,
    #[serde(default)]
    pub has_choices: bool,
    #[serde(default)]
    pub can_answer: Option<bool>,
    #[serde(default)]
    pub is_document_approval: Option<bool>,
    #[serde(default)]
    pub approval_progress: Option<ApprovalProgress>,
    pub can_reassign: Option<bool>,
    pub can_withdraw: Option<bool>,
    /// Whether the caller may change this accepted or rejected decision's
    /// answer now. An API without answer changes leaves it out.
    #[serde(default)]
    pub can_change_answer: Option<bool>,
    pub assignee_id: Option<String>,
    pub assignee: Option<DecisionMember>,
    #[serde(default)]
    pub required_approvers: Option<Vec<DecisionMember>>,
    pub required_approver: Option<DecisionMember>,
    pub primary_issue_id: Option<String>,
    /// The date given when the decision was logged; answering keeps it.
    pub decided_on: String,
    /// When the proposal was answered. Empty for a decision logged as
    /// already decided, and from an API that does not send it.
    #[serde(default)]
    pub answered_at: Option<String>,
    pub project_id: String,
    pub project_key: String,
    #[serde(default)]
    pub project: Option<DecisionScope>,
    #[serde(default)]
    pub supersedes_id: Option<String>,
    #[serde(default)]
    pub superseded_by_id: Option<String>,
    #[serde(default)]
    pub supersedes: Option<DecisionSummary>,
    #[serde(default)]
    pub superseded_by: Option<DecisionSummary>,
    pub issues: DecisionIssues,
    pub tags: Vec<String>,
    pub made_by_type: DecisionMakerType,
    #[serde(default)]
    pub made_by_user_id: Option<String>,
    #[serde(default, rename = "madeBy")]
    pub human_makers: DecisionMakers,
    #[serde(default)]
    pub made_by_agent_name: Option<String>,
    #[serde(default)]
    pub made_by_agent_rank: Option<AgentRank>,
    #[serde(default)]
    pub made_by_agent_model: Option<String>,
    #[serde(default)]
    pub evidence_kind: Option<DecisionEvidenceKind>,
    #[serde(default)]
    pub evidence_reference: Option<String>,
    #[serde(default)]
    pub evidence_excerpt: Option<String>,
    pub recorded_by_user_id: String,
    #[serde(default)]
    pub version: Option<u32>,
    pub revision_number: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalProgress {
    pub mode: String,
    pub approvers: Vec<String>,
    pub rule_version: String,
    pub approved_by: Vec<String>,
}

impl DecisionListItem {
    /// The day the decision was made: when its proposal was answered, or
    /// else the date it was logged with. An unset API DateOnly is not a real
    /// decision date.
    pub fn decided_on(&self) -> Option<NaiveDate> {
        self.answered_at.as_deref().and_then(local_day).or_else(|| {
            NaiveDate::parse_from_str(&self.decided_on, "%Y-%m-%d")
                .ok()
                .filter(|date| Some(*date) != NaiveDate::from_ymd_opt(1, 1, 1))
        })
    }

    /// The day the decision was logged.
    pub fn created_on(&self) -> Option<NaiveDate> {
        local_day(&self.created_at)
    }
}

/// An API timestamp's day in the viewer's time zone.
fn local_day(stamp: &str) -> Option<NaiveDate> {
    let stamp = DateTime::parse_from_rfc3339(stamp).ok()?;
    Some(stamp.with_timezone(&Local).date_naive())
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionDetail {
    #[serde(flatten)]
    pub item: DecisionListItem,
    pub decision: String,
    pub context: String,
    pub why: String,
    pub implications: String,
    pub alternatives: String,
    pub choices: Option<DecisionChoices>,
    pub selected_option_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_answer: Option<String>,
    pub answer_notes: Option<String>,
    pub chat_expires_at: Option<chrono::DateTime<chrono::Utc>>,
    pub chat_answer_source: Option<DecisionChatSource>,
    pub recorder_irc_account: Option<String>,
    #[serde(default)]
    pub accepted_at: Option<String>,
    #[serde(default)]
    pub rejected_at: Option<String>,
    #[serde(default)]
    pub accepted_by_user_id: Option<String>,
    #[serde(default)]
    pub rejected_by_user_id: Option<String>,
    pub withdrawn_at: Option<String>,
    pub withdrawn_by_user_id: Option<String>,
    pub withdrawal_reason: Option<String>,
    pub provenance: DecisionProvenance,
    pub recorded_by: DecisionMember,
    /// The answer's changes, newest first.
    #[serde(default)]
    pub answer_changes: Vec<DecisionAnswerChange>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionChoices {
    pub options: Vec<DecisionOption>,
    pub recommended_option_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub design_approval: Option<DesignApproval>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_approval: Option<DesignApproval>,
}

impl DecisionChoices {
    pub fn approval(&self) -> Option<(&DesignApproval, bool)> {
        self.design_approval
            .as_ref()
            .map(|target| (target, true))
            .or_else(|| {
                self.document_approval
                    .as_ref()
                    .map(|target| (target, false))
            })
    }
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignApproval {
    pub issue_id: String,
    pub document_id: String,
    pub document_revision: u32,
    pub document_reference: Option<String>,
    pub revision_notes: Option<String>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
pub struct DecisionOption {
    pub id: String,
    pub label: String,
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<DecisionOptionNotes>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum DecisionOptionNotes {
    Optional,
    Required,
}

#[derive(Clone, Deserialize, serde::Serialize)]
pub struct DecisionChatSource {
    pub kind: String,
    pub reference: String,
}

impl DecisionDetail {
    pub fn selected_option(&self) -> Option<&DecisionOption> {
        self.option(self.selected_option_id.as_deref()?)
    }

    pub fn option(&self, id: &str) -> Option<&DecisionOption> {
        self.choices
            .as_ref()?
            .options
            .iter()
            .find(|option| option.id == id)
    }
}

impl Deref for DecisionDetail {
    type Target = DecisionListItem;

    fn deref(&self) -> &Self::Target {
        &self.item
    }
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionSummary {
    pub id: String,
    pub title: String,
    pub status: DecisionStatus,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionScope {
    pub id: String,
    pub name: String,
    pub archived: bool,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionIssue {
    pub id: String,
    pub identifier: String,
    pub title: String,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionIssues {
    pub items: Vec<DecisionIssue>,
    pub count: i32,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionProvenance {
    pub made_by_type: DecisionMakerType,
    #[serde(default)]
    pub made_by_user_id: Option<String>,
    #[serde(default)]
    pub made_by_agent_name: Option<String>,
    #[serde(default)]
    pub made_by_agent_rank: Option<AgentRank>,
    #[serde(default)]
    pub made_by_agent_model: Option<String>,
    #[serde(default)]
    pub evidence_kind: Option<DecisionEvidenceKind>,
    #[serde(default)]
    pub evidence_reference: Option<String>,
    #[serde(default)]
    pub evidence_excerpt: Option<String>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionMember {
    pub user_id: String,
    pub display_name: String,
    pub available: bool,
    /// User kind, as in `Person` and `Me`; preserve unknown kinds.
    pub kind: String,
}

/// The Subspace API supplies one maker. The NETT adapter may supply several.
#[derive(Clone, Default, Deserialize, serde::Serialize)]
#[serde(untagged)]
pub enum DecisionMakers {
    Person(DecisionMember),
    People(Vec<DecisionMember>),
    #[default]
    Unavailable,
}

impl DecisionMakers {
    pub fn people(&self) -> &[DecisionMember] {
        match self {
            Self::Person(person) => std::slice::from_ref(person),
            Self::People(people) => people,
            Self::Unavailable => &[],
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionRevision {
    pub id: String,
    pub number: u32,
    pub saved_at: String,
    pub saved_by: DecisionMember,
    pub changed_fields: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DecisionRevisionDetail {
    pub revision: DecisionRevision,
    pub snapshot: DecisionDetail,
    pub current_version: u32,
    pub current_revision_number: u32,
    pub previous_revision_id: Option<String>,
    pub next_revision_id: Option<String>,
}
