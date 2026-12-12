use serde::Serialize;

use super::{IssueEvidence, IssueEvidenceImage};
use crate::{Backend, Client, Error, transport, uploads::ImageDeclaration};

pub const MAX_ISSUE_EVIDENCE_IMAGES: usize = 12;
pub const MAX_ISSUE_EVIDENCE_IMAGE_BYTES: usize = 10_000_000;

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
    pub fn add_issue_evidence(
        &self,
        issue: &str,
        fields: &IssueEvidenceFields,
    ) -> Result<IssueEvidence, Error> {
        self.write_issue_evidence(issue, &[], |agent, url| agent.post(url), Some(fields))
    }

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
        let url = self.issue_evidence_url(issue, tail)?;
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
        let saved: IssueEvidence = transport::read_json(transport::check_response(response)?)?;
        if saved.issue_id != issue
            || tail.first().is_some_and(|id| *id != saved.id)
            || saved.id.is_empty()
        {
            return Err(Error::InvalidResponse);
        }
        self.current()?;
        Ok(saved)
    }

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
        let url = self.issue_evidence_url(issue, &[entry, "images"])?;
        let response = self
            .send_multipart(&url, declaration, bytes)
            .map_err(|_| Error::Network)?;
        let image: IssueEvidenceImage = transport::read_json(transport::check_response(response)?)?;
        if image.id.is_empty() || !image.matches(declaration) {
            return Err(Error::InvalidResponse);
        }
        self.current()?;
        Ok(image)
    }

    fn issue_evidence_url(&self, issue: &str, tail: &[&str]) -> Result<url::Url, Error> {
        self.current()?;
        if self.backend != Backend::Subspace {
            return Err(Error::Unsupported);
        }
        let mut path = vec!["issues", issue, "evidence"];
        path.extend_from_slice(tail);
        self.endpoint(&path, &[])
    }
}

impl IssueEvidenceImage {
    pub fn matches(&self, declaration: &ImageDeclaration) -> bool {
        self.file_name == declaration.file_name()
            && self.content_type == declaration.content_type
            && self.size_bytes == declaration.size_bytes as i64
            && self.sha256.eq_ignore_ascii_case(&declaration.sha256)
    }
}
