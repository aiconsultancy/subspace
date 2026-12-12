use serde::Serialize;
use ureq::{
    Body,
    http::{Response, StatusCode},
};
use uuid::Uuid;

use super::{IssueEvidence, IssueEvidenceImage, unmarked_not_found};
use crate::{Backend, Client, Error, transport, uploads::ImageDeclaration};

pub const MAX_ISSUE_EVIDENCE_IMAGES: usize = 12;
pub const MAX_ISSUE_EVIDENCE_IMAGE_BYTES: usize = crate::uploads::MAX_IMAGE_BYTES;

use super::{IssueEvidenceChanges, IssueEvidenceFields};

#[derive(Serialize)]
struct IssueEvidenceEdit<'a> {
    version: u32,
    #[serde(flatten)]
    fields: &'a IssueEvidenceChanges,
}

#[derive(Serialize)]
struct IssueEvidenceVersion {
    version: u32,
}

// qual:allow(coupling, oi) reason: "Evidence routes share the scoped JSON and multipart transports with independent response contracts."
impl Client {
    /// Add evidence to the issue identified by its UUID.
    pub fn add_issue_evidence(
        &self,
        issue: &str,
        fields: &IssueEvidenceFields,
    ) -> Result<IssueEvidence, Error> {
        self.write_issue_evidence(issue, &[], |agent, url| agent.post(url), Some(fields))
    }

    /// Edit evidence on the issue identified by its UUID.
    pub fn edit_issue_evidence(
        &self,
        issue: &str,
        entry: &str,
        version: u32,
        fields: &IssueEvidenceChanges,
    ) -> Result<IssueEvidence, Error> {
        self.write_issue_evidence(
            issue,
            &[entry],
            |agent, url| agent.patch(url),
            Some(&IssueEvidenceEdit { version, fields }),
        )
    }

    /// Remove evidence from the issue identified by its UUID.
    pub fn remove_issue_evidence(
        &self,
        issue: &str,
        entry: &str,
        version: u32,
    ) -> Result<IssueEvidence, Error> {
        self.write_issue_evidence(
            issue,
            &[entry, "remove"],
            |agent, url| agent.post(url),
            Some(&IssueEvidenceVersion { version }),
        )
    }

    /// Remove a screenshot from evidence on the issue identified by its UUID.
    pub fn remove_issue_evidence_image(
        &self,
        issue: &str,
        entry: &str,
        image: &str,
    ) -> Result<IssueEvidence, Error> {
        self.write_issue_evidence(
            issue,
            &[entry, "images", image, "remove"],
            |agent, url| agent.post(url),
            None::<&()>,
        )
    }

    fn write_issue_evidence(
        &self,
        issue: &str,
        tail: &[&str],
        request: impl FnOnce(&ureq::Agent, &str) -> ureq::RequestBuilder<ureq::typestate::WithBody>,
        body: Option<&impl Serialize>,
    ) -> Result<IssueEvidence, Error> {
        let issue_id = Uuid::parse_str(issue).map_err(|_| Error::InvalidRequest)?;
        let url = self.issue_evidence_url(issue_id, tail)?;
        let body = body
            .map(serde_json::to_vec)
            .transpose()
            .map_err(|_| Error::InvalidRequest)?;
        let response = transport::send_json(
            self,
            &url,
            request(&self.agent, url.as_str()),
            body.as_deref().unwrap_or_default(),
            transport::READ_TIMEOUT,
        )
        .map_err(|_| Error::Network)?;
        let mut saved: IssueEvidence = transport::read_json(check_write_response(response)?)?;
        if Uuid::parse_str(&saved.issue_id).ok() != Some(issue_id)
            || tail.first().is_some_and(|id| *id != saved.id)
            || saved.id.is_empty()
        {
            return Err(Error::InvalidResponse);
        }
        self.current()?;
        issue.clone_into(&mut saved.issue_id);
        Ok(saved)
    }

    /// Upload a screenshot to evidence on the issue identified by its UUID.
    pub fn upload_issue_evidence_image(
        &self,
        issue: &str,
        entry: &str,
        declaration: &ImageDeclaration,
        bytes: &[u8],
    ) -> Result<IssueEvidenceImage, Error> {
        if !declaration.is_image()
            || bytes.len() > MAX_ISSUE_EVIDENCE_IMAGE_BYTES
            || !declaration.unchanged(bytes)
        {
            return Err(Error::InvalidRequest);
        }
        let issue = Uuid::parse_str(issue).map_err(|_| Error::InvalidRequest)?;
        let url = self.issue_evidence_url(issue, &[entry, "images"])?;
        let response = self
            .send_multipart(&url, declaration, bytes)
            .map_err(|_| Error::Network)?;
        let image: IssueEvidenceImage = transport::read_json(check_write_response(response)?)?;
        if image.id.is_empty() || !image.matches(declaration) {
            return Err(Error::InvalidResponse);
        }
        self.current()?;
        Ok(image)
    }

    fn issue_evidence_url(&self, issue: Uuid, tail: &[&str]) -> Result<url::Url, Error> {
        self.current()?;
        if self.backend != Backend::Subspace {
            return Err(Error::Unsupported);
        }
        let issue = issue.to_string();
        let mut path = vec!["issues", &issue, "evidence"];
        path.extend_from_slice(tail);
        self.endpoint(&path, &[])
    }
}

fn check_write_response(response: Response<Body>) -> Result<Response<Body>, Error> {
    if matches!(
        response.status(),
        StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED
    ) || unmarked_not_found(&response)
    {
        return Err(Error::Unsupported);
    }
    transport::check_response(response)
}

impl IssueEvidenceImage {
    pub fn matches(&self, declaration: &ImageDeclaration) -> bool {
        self.file_name == declaration.file_name()
            && self.content_type == declaration.content_type
            && self.size_bytes == declaration.size_bytes as i64
            && self.sha256.eq_ignore_ascii_case(&declaration.sha256)
    }
}
