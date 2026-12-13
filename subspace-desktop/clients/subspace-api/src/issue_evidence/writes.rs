use serde::Serialize;
use uuid::Uuid;

use super::{
    EvidenceWriteError, IssueEvidence, IssueEvidenceUpload, problems::check_evidence_response,
};
use crate::{Backend, Client, Error, transport, uploads::ImageDeclaration};

pub const MAX_ISSUE_EVIDENCE_IMAGES: usize = 12;
pub const MAX_ISSUE_EVIDENCE_IMAGE_BYTES: usize = crate::uploads::MAX_IMAGE_BYTES;

use super::{IssueEvidenceChanges, IssueEvidenceFields};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IssueEvidenceAdd<'a> {
    #[serde(flatten)]
    fields: &'a IssueEvidenceFields,
    idempotency_key: Uuid,
}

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
    /// Add evidence to the issue identified by its UUID, with a request key for retries.
    pub fn add_issue_evidence(
        &self,
        issue: &str,
        fields: &IssueEvidenceFields,
        idempotency_key: Uuid,
    ) -> Result<IssueEvidence, EvidenceWriteError> {
        self.write_issue_evidence(
            issue,
            &[],
            |agent, url| agent.post(url),
            Some(&IssueEvidenceAdd {
                fields,
                idempotency_key,
            }),
        )
    }

    /// Edit evidence on the issue identified by its UUID.
    pub fn edit_issue_evidence(
        &self,
        issue: &str,
        entry: &str,
        version: u32,
        fields: &IssueEvidenceChanges,
    ) -> Result<IssueEvidence, EvidenceWriteError> {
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
    ) -> Result<IssueEvidence, EvidenceWriteError> {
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
    ) -> Result<IssueEvidence, EvidenceWriteError> {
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
    ) -> Result<IssueEvidence, EvidenceWriteError> {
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
        let saved: IssueEvidence = transport::read_json(check_evidence_response(response)?)?;
        if Uuid::parse_str(&saved.issue_id).ok() != Some(issue_id)
            || tail.first().is_some_and(|id| *id != saved.id)
            || saved.id.is_empty()
        {
            return Err(Error::InvalidResponse.into());
        }
        self.current()?;
        Ok(saved)
    }

    /// Upload a screenshot with a stable request key for retries.
    pub fn upload_issue_evidence_image(
        &self,
        issue: &str,
        entry: &str,
        declaration: &ImageDeclaration,
        bytes: &[u8],
        key: Uuid,
    ) -> Result<IssueEvidenceUpload, EvidenceWriteError> {
        if !declaration.is_image()
            || bytes.len() > MAX_ISSUE_EVIDENCE_IMAGE_BYTES
            || !declaration.unchanged(bytes)
        {
            return Err(Error::InvalidRequest.into());
        }
        let issue = Uuid::parse_str(issue).map_err(|_| Error::InvalidRequest)?;
        let url = self.issue_evidence_url(issue, &[entry, "images"])?;
        let response = self
            .send_multipart_for_request(&url, declaration, bytes, Some(key))
            .map_err(|_| Error::Network)?;
        let saved: IssueEvidenceUpload = transport::read_json(check_evidence_response(response)?)?;
        if saved.image.id.is_empty() || !saved.image.matches(declaration) {
            return Err(Error::InvalidResponse.into());
        }
        self.current()?;
        Ok(saved)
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

impl super::IssueEvidenceImage {
    fn matches(&self, declaration: &ImageDeclaration) -> bool {
        self.file_name == declaration.file_name()
            && self.content_type == declaration.content_type
            && self.size_bytes == declaration.size_bytes as i64
            && self.sha256.eq_ignore_ascii_case(&declaration.sha256)
    }
}
