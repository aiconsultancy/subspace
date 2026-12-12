//! Read-only issue evidence and the private route for its screenshots.
use serde::Deserialize;

use crate::{
    Backend, Client, Error,
    model::{IssueMedia, MediaBinding, Page, Person, RelayedCrew},
    transport,
};

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueEvidence {
    pub id: String,
    pub issue_id: String,
    pub title: String,
    pub note: Option<String>,
    pub media: Vec<IssueEvidenceImage>,
    pub pull_request_url: Option<String>,
    pub commit_sha: Option<String>,
    pub created_by: Person,
    pub updated_by: Option<Person>,
    pub relayed_crew: Option<RelayedCrew>,
    pub source: IssueEvidenceSource,
    pub created_at: String,
    pub updated_at: String,
    pub version: u32,
    pub can_edit: bool,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub enum IssueEvidenceSource {
    Rest,
    Mcp,
    #[serde(other)]
    Other,
}

#[derive(Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct IssueEvidenceImage {
    pub id: String,
    pub file_name: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub sha256: String,
    pub url: String,
}

impl IssueEvidence {
    /// Descriptors for the shared preview pipeline, bound to this entry.
    pub fn screenshots(&self) -> impl Iterator<Item = IssueMedia> + '_ {
        self.media.iter().map(|image| IssueMedia {
            media_id: image.id.clone(),
            version: 0,
            kind: "evidence".into(),
            file_name: image.file_name.clone(),
            content_type: image.content_type.clone(),
            size_bytes: image.size_bytes,
            url: image.url.clone(),
            markdown_reference: None,
            sha256: image.sha256.clone(),
            public_file_id: String::new(),
            expires_at: None,
            removal: Default::default(),
            binding: MediaBinding::IssueEvidence {
                issue: self.issue_id.clone(),
                entry: self.id.clone(),
            },
        })
    }
}

// qual:allow(coupling, oi) reason: "Evidence reads compose the scoped client transport, checked pagination and shared media byte limits."
impl Client {
    /// Read every page so the detail and inspector can show an exact count.
    /// An empty router 404 is ambiguous. A problem response means the issue is gone.
    pub fn issue_evidence(&self, reference: &str) -> Result<Option<Vec<IssueEvidence>>, Error> {
        if self.backend != Backend::Subspace {
            return Ok(None);
        }
        let entries = match self.get_pages_using(&[], |query| self.evidence_page(reference, query))
        {
            Err(Error::UnexpectedStatus(405 | 501)) => return Ok(None),
            result => result?,
        };
        if let Ok(issue_id) = uuid::Uuid::parse_str(reference)
            && entries
                .iter()
                .any(|entry| uuid::Uuid::parse_str(&entry.issue_id).ok() != Some(issue_id))
        {
            return Err(Error::InvalidResponse);
        }
        Ok(Some(entries))
    }

    fn evidence_page(
        &self,
        reference: &str,
        query: &[(String, String)],
    ) -> Result<Page<IssueEvidence>, Error> {
        let url = transport::endpoint(&self.base, &["issues", reference, "evidence"], query)?;
        let response = transport::get_response(&self.agent, &url, self.access_jwt.as_ref())?;
        if response.status() == ureq::http::StatusCode::NOT_FOUND
            && !transport::is_problem_response(&response)
        {
            return Err(Error::UnexpectedStatus(response.status().as_u16()));
        }
        transport::read_json(transport::check_response(response)?)
    }

    pub(crate) fn fetch_issue_evidence_image(
        &self,
        issue: &str,
        entry: &str,
        media: &IssueMedia,
        limit: usize,
    ) -> Result<Vec<u8>, Error> {
        if self.backend != Backend::Subspace {
            return Err(Error::NotFound);
        }
        self.fetch_media(
            &[
                "issues",
                issue,
                "evidence",
                entry,
                "images",
                &media.media_id,
            ],
            media,
            limit,
        )
    }
}
