//! Projections of Subspace API v1 OpenAPI. Serde field names are the Subspace API REST JSON contract.
//! Unknown fields remain forward compatible; no unused service enums are copied.

use serde::Deserialize;
mod activity;
mod comment;
mod debug;
mod decision;
mod initiative;
mod media;
mod notification;
mod person;
mod project;
pub use decision::{
    AgentRank, DecisionAnswer, DecisionAnswerChange, DecisionChatSource, DecisionChoices,
    DecisionComment, DecisionDetail, DecisionEvidenceKind, DecisionIssue, DecisionIssues,
    DecisionListItem, DecisionMakerType, DecisionMember, DecisionOption, DecisionOptionNotes,
    DecisionProvenance, DecisionRevision, DecisionRevisionDetail, DecisionScope, DecisionStatus,
    DecisionSummary, DesignApproval,
};
pub use initiative::{Fleet, FleetAgent, FleetShip, MemberInitiative};
pub use media::IssueMedia;
pub(crate) use media::MediaBinding;
pub use notification::{
    Actor, IssueSubscription, Notification, NotificationFilter, NotificationFrom, NotificationType,
    UnreadCounts, UnreadGroup, important,
};
pub use person::{Agent, Me, Person, ScopedAccess};
pub use project::{Project, ProjectAccess};
mod pull_request;
pub use activity::{
    ActivityActor, ActivityActorType, ActivityKind, ActivityPage, ActivityReferences,
    IssueActivity, LastActivity,
};
pub use comment::{Comment, CommentProvenance};
pub use pull_request::{PullRequest, PullRequestRepository, PullRequestSummary};

/// Complete counts and bounded first pages, including empty terminal groups.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueGroups {
    pub group_by: String,
    pub groups: Vec<IssueGroup>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueGroup {
    pub state_id: Option<String>,
    pub state_type: String,
    pub count: u32,
    pub items: Vec<IssueListItem>,
    pub next_cursor: Option<String>,
}

impl IssueGroup {
    /// A group reference for reading its continuation pages. It names the state
    /// the page is read from; it carries no rows and no count.
    pub fn for_page(state_id: Option<String>, state_type: String) -> Self {
        Self {
            state_id,
            state_type,
            count: 0,
            items: Vec::new(),
            next_cursor: None,
        }
    }
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Page<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct WorkflowState {
    pub id: String,
    pub project_id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub position: i32,
    pub is_default: bool,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueFields {
    pub id: String,
    pub identifier: String,
    pub project_id: String,
    pub project_key: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub title: String,
    pub summary: Option<String>,
    pub state: StateSummary,
    pub assignee: Option<Person>,
    pub owner: Option<Person>,
    pub priority: i32,
    pub estimate: Option<f64>,
    pub due_date: Option<String>,
    pub labels: Vec<Label>,
    pub milestone_id: Option<String>,
    pub parent_id: Option<String>,
    pub blocked: bool,
    pub archived_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub version: i64,
    pub progress: Option<Progress>,
    pub comment_count: i32,
    pub todo_counts: TodoCounts,
    pub last_activity_at: String,
    pub last_activity: Option<LastActivity>,
    pub relayed_crew: Option<RelayedCrew>,
    pub provenance: Option<IssueProvenance>,
    pub cycle: Option<CycleSummary>,
    pub cycle_id: Option<String>,
    pub pull_request_summary: Option<PullRequestSummary>,
    /// Whether the issue is flagged Ready for agents, for a fleet's agents to
    /// pick up; `None` when the service did not send it.
    #[serde(default)]
    pub ready_for_agents: Option<bool>,
    /// NETT only: the planning project, apart from the issue team that the
    /// desktop calls the issue's project.
    #[serde(default)]
    pub planning_project: Option<PlanningProject>,
}

/// A NETT planning project an issue belongs to.
#[derive(Clone, Debug, Deserialize, serde::Serialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct PlanningProject {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueListItem {
    #[serde(flatten)]
    pub fields: IssueFields,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueDetail {
    #[serde(flatten)]
    pub fields: IssueFields,
    pub description: Option<String>,
    #[serde(default)]
    pub mentions: Vec<MentionStatus>,
    pub todos: Vec<Todo>,
    pub created_by: Option<Person>,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub canceled_at: Option<String>,
    pub archived_by: Option<Person>,
    pub parent: Option<IssueReference>,
    pub duplicate_of: Option<IssueReference>,
    pub children: Option<Page<IssueListItem>>,
    pub relations: Option<Page<Relation>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub human_approval: Option<HumanApprovalStatus>,
    /// Whether the person follows the issue; `None` from a service that
    /// does not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subscription: Option<IssueSubscription>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanApprovalStatus {
    pub all_met: bool,
    pub frontend_design_required: bool,
    pub items: Vec<HumanApprovalItem>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanApprovalItem {
    pub document_id: String,
    pub document_reference: String,
    pub title: String,
    pub revision: u32,
    pub status: String,
    pub decision_reference: Option<String>,
}

/// Active members may have canRead or cannotRead status. notMember has no name.
#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct MentionStatus {
    pub user_id: String,
    pub status: String,
    pub display_name: Option<String>,
    pub role: Option<String>,
    pub reason: Option<String>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueProvenance {
    pub source_system: String,
    pub original_identifier: String,
    pub original_url: Option<String>,
    pub original_creator_name: Option<String>,
    pub original_created_at: Option<String>,
    pub original_started_at: Option<String>,
    pub original_completed_at: Option<String>,
    pub original_canceled_at: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
#[non_exhaustive]
pub struct StateSummary {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[non_exhaustive]
pub struct Label {
    pub id: String,
    pub name: String,
    pub color: String,
    pub state: String,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Progress {
    pub done: i32,
    pub total: i32,
    pub canceled: i32,
    pub duplicate: i32,
    pub sample: Vec<ProgressSample>,
    pub has_more: bool,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ProgressSample {
    pub id: String,
    pub state_type: String,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[non_exhaustive]
pub struct CycleSummary {
    pub id: String,
    pub number: i32,
    pub state: String,
}

#[derive(Clone, PartialEq, Eq, Deserialize, serde::Serialize)]
#[non_exhaustive]
pub struct IssueReference {
    pub id: String,
    pub identifier: String,
    pub title: String,
    pub summary: Option<String>,
    #[serde(rename = "type")]
    pub kind: String,
    pub state: StateSummary,
    pub archived: bool,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[non_exhaustive]
pub struct Relation {
    #[serde(flatten)]
    pub issue: IssueListItem,
    pub kind: String,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
#[non_exhaustive]
pub struct TodoCounts {
    pub total: i32,
    pub done: i32,
}

#[derive(Clone, Deserialize, serde::Serialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct RelayedCrew {
    pub name: String,
    pub model: String,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Todo {
    pub id: String,
    pub issue_id: String,
    pub text: String,
    pub done: bool,
    pub position: i32,
    pub created_by: Person,
    pub created_at: String,
    pub done_by: Option<Person>,
    pub done_at: Option<String>,
    pub updated_by: Option<Person>,
    pub updated_at: String,
    pub version: i64,
    pub relayed_crew: Option<RelayedCrew>,
    pub updated_relayed_crew: Option<RelayedCrew>,
}

impl std::ops::Deref for IssueListItem {
    type Target = IssueFields;
    fn deref(&self) -> &IssueFields {
        &self.fields
    }
}
