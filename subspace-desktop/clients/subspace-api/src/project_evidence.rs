//! Project-wide previews of issue evidence.
use serde::Deserialize;

use crate::{
    Backend, Client, Error, PageRequest, issue_evidence::IssueEvidence, model::StateSummary,
    query::MAX_LIST_PAGE_SIZE, transport,
};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum ProjectEvidenceGroupBy {
    #[default]
    Tracker,
    Milestone,
    None,
}

impl ProjectEvidenceGroupBy {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Tracker => "tracker",
            Self::Milestone => "milestone",
            Self::None => "none",
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum ProjectEvidenceState {
    #[default]
    All,
    Completed,
    Open,
}

impl ProjectEvidenceState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Completed => "completed",
            Self::Open => "open",
        }
    }
}

#[derive(Clone, Copy, Default)]
pub enum ProjectEvidenceAuthor {
    #[default]
    Anyone,
    People,
    Agents,
}

impl ProjectEvidenceAuthor {
    fn as_str(self) -> &'static str {
        match self {
            Self::Anyone => "anyone",
            Self::People => "people",
            Self::Agents => "agents",
        }
    }
}

#[derive(Default)]
#[non_exhaustive]
pub struct ProjectEvidenceQuery {
    pub group_by: ProjectEvidenceGroupBy,
    pub state: ProjectEvidenceState,
    pub added_by: ProjectEvidenceAuthor,
    pub search: Option<String>,
    pub page: PageRequest,
}

impl ProjectEvidenceQuery {
    fn parameters(&self) -> Result<Vec<(String, String)>, Error> {
        let mut query = self.page.parameters(MAX_LIST_PAGE_SIZE)?;
        query.extend([
            ("groupBy".into(), self.group_by.as_str().into()),
            ("state".into(), self.state.as_str().into()),
            ("addedBy".into(), self.added_by.as_str().into()),
        ]);
        query.extend(self.search.iter().map(|text| ("q".into(), text.clone())));
        Ok(query)
    }
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ProjectEvidence {
    pub summary: ProjectEvidenceSummary,
    pub groups: Vec<ProjectEvidenceGroup>,
    pub items: Vec<ProjectEvidenceIssue>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ProjectEvidenceSummary {
    pub issues_with_evidence: u32,
    pub entries: u32,
    pub completed_without_evidence: u32,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ProjectEvidenceGroup {
    pub key: String,
    pub tracker: Option<ProjectEvidenceParent>,
    pub milestone: Option<ProjectEvidenceMilestone>,
    pub issues_with_evidence: u32,
    pub issues_total: u32,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProjectEvidenceParent {
    pub id: String,
    pub identifier: String,
    pub title: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[non_exhaustive]
pub struct ProjectEvidenceMilestone {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct ProjectEvidenceIssue {
    pub id: String,
    pub identifier: String,
    pub title: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub state: StateSummary,
    pub parent: Option<ProjectEvidenceParent>,
    pub milestone: Option<ProjectEvidenceMilestone>,
    pub group_key: String,
    pub evidence_count: u32,
    pub latest_evidence_at: String,
    pub evidence: Vec<IssueEvidence>,
}

// qual:allow(coupling, oi) reason: "The public read fences the account and checks evidence ownership before returning previews."
impl Client {
    /// A page of issue previews with counts and the group directory for the query.
    /// Returns `None` if the server does not offer project evidence.
    pub fn project_evidence(
        &self,
        project: &str,
        query: &ProjectEvidenceQuery,
    ) -> Result<Option<ProjectEvidence>, Error> {
        if self.backend != Backend::Subspace {
            return Ok(None);
        }
        let parameters = query.parameters()?;
        let url = transport::endpoint(&self.base, &["projects", project, "evidence"], &parameters)?;
        self.current()?;
        let result: Result<ProjectEvidence, Error> =
            transport::get_evidence(&self.agent, &url, self.access_jwt.as_ref());
        self.current()?;
        match result {
            Ok(page) if page.entries_belong_to_issues() => Ok(Some(page)),
            Ok(_) => Err(Error::InvalidResponse),
            Err(Error::UnexpectedStatus(404 | 405 | 501)) => Ok(None),
            Err(error) => Err(error),
        }
    }
}

impl ProjectEvidence {
    fn entries_belong_to_issues(&self) -> bool {
        self.items.iter().all(|row| {
            row.evidence
                .iter()
                .all(|entry| entry.issue_id.eq_ignore_ascii_case(&row.id))
        })
    }
}
