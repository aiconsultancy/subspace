//! Project-wide previews of issue evidence.
use std::collections::HashSet;

use serde::Deserialize;
use ureq::{
    Body,
    http::{Response, StatusCode},
};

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

pub enum ProjectEvidenceRead {
    Page(ProjectEvidence),
    Unsupported,
    /// The ordered result changed and the caller must restart from page one.
    StaleCursor,
}

// qual:allow(coupling, oi) reason: "The public read fences the account and checks evidence ownership before returning previews."
impl Client {
    /// A page of issue previews with counts and the group directory for the query.
    pub fn project_evidence(
        &self,
        project: &str,
        query: &ProjectEvidenceQuery,
    ) -> Result<ProjectEvidenceRead, Error> {
        if self.backend != Backend::Subspace {
            return Ok(ProjectEvidenceRead::Unsupported);
        }
        let parameters = query.parameters()?;
        let url = transport::endpoint(&self.base, &["projects", project, "evidence"], &parameters)?;
        self.current()?;
        let result = transport::get_response(&self.agent, &url, self.access_jwt.as_ref())
            .and_then(|response| read_page(response, query.page.cursor.is_some()))
            .inspect_err(|error| self.features.missed(*error));
        self.current()?;
        match result {
            Ok(ProjectEvidenceRead::Page(page)) if !page.valid_rows() => {
                Err(Error::InvalidResponse)
            }
            Err(Error::UnexpectedStatus(404 | 405 | 501)) => Ok(ProjectEvidenceRead::Unsupported),
            result => result,
        }
    }
}

fn read_page(response: Response<Body>, continuation: bool) -> Result<ProjectEvidenceRead, Error> {
    if continuation
        && response.status() == StatusCode::CONFLICT
        && transport::is_problem_response(&response)
    {
        return cursor_conflict(response);
    }
    transport::read_json(transport::check_evidence_response(response)?)
        .map(ProjectEvidenceRead::Page)
}

fn cursor_conflict(response: Response<Body>) -> Result<ProjectEvidenceRead, Error> {
    #[derive(Deserialize)]
    struct Problem {
        #[serde(rename = "type")]
        kind: String,
    }
    match transport::read_json::<Problem>(response)
        .as_ref()
        .map(|problem| problem.kind.as_str())
    {
        Ok("urn:subspace:problem:stale-cursor") => Ok(ProjectEvidenceRead::StaleCursor),
        _ => Err(Error::UnexpectedStatus(StatusCode::CONFLICT.as_u16())),
    }
}

impl ProjectEvidence {
    /// Checks that every row belongs to a listed group and owns its evidence.
    pub fn valid_rows(&self) -> bool {
        let groups: HashSet<_> = self.groups.iter().map(|group| group.key.as_str()).collect();
        self.items.iter().all(|row| {
            groups.contains(row.group_key.as_str())
                && row
                    .evidence
                    .iter()
                    .all(|entry| entry.issue_id.eq_ignore_ascii_case(&row.id))
        })
    }
}
