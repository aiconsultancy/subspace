use super::{AttachmentAttempt, AttachmentProtocol, ImageDeclaration, UploadError};
use crate::{
    Client,
    media::ImageMetadata,
    model::{IssueMedia, MediaBinding},
    transport,
};
use ureq::http::StatusCode;

mod multipart;
use multipart::classify;

// qual:allow(coupling, oi) reason: "The write boundary composes bounded multipart encoding, one transport attempt and safe response classification."
impl Client {
    pub fn upload_attachment(
        &self,
        issue: &str,
        declaration: &ImageDeclaration,
        bytes: &[u8],
    ) -> Result<IssueMedia, UploadError> {
        if !declaration.unchanged(bytes) {
            return Err(UploadError::InvalidImage);
        }
        if self.backend == crate::Backend::Nett {
            let key = uuid::Uuid::new_v4().to_string();
            return self
                .nett_upload_attachment(issue, &key, declaration, bytes)
                .result;
        }
        self.upload_subspace_media(issue, declaration, bytes, declaration.is_image())
    }

    fn upload_subspace_media(
        &self,
        issue: &str,
        declaration: &ImageDeclaration,
        bytes: &[u8],
        inline_image: bool,
    ) -> Result<IssueMedia, UploadError> {
        if !self.backend_supports_uploads() {
            return Err(UploadError::Refused {
                status: StatusCode::NOT_IMPLEMENTED.as_u16(),
                retry_after: 0,
            });
        }
        let route = if inline_image {
            "images"
        } else {
            "attachments"
        };
        let url = self
            .endpoint(&["issues", issue, route], &[])
            .map_err(|_| UploadError::Removed)?;
        let response = classify(self.send_multipart(&url, declaration, bytes)?)?;
        if inline_image {
            let metadata: ImageMetadata =
                transport::read_json(response).map_err(|_| UploadError::Checking)?;
            let media = metadata.descriptor();
            return declaration
                .matches(&media)
                .then_some(media)
                .ok_or(UploadError::Checking);
        }
        let media: IssueMedia =
            transport::read_json(response).map_err(|_| UploadError::Checking)?;
        declaration
            .matches(&media)
            .then_some(media)
            .ok_or(UploadError::Checking)
    }

    fn backend_supports_uploads(&self) -> bool {
        self.serves(crate::backend::Feature::Attachments)
    }

    /// A standalone attachment on the issue. On NETT `request_key` names the
    /// reservation, and the attempt says which transfer it reserved and
    /// whether its bytes may have been stored.
    pub fn upload_issue_attachment(
        &self,
        issue: &str,
        request_key: &str,
        declaration: &ImageDeclaration,
        bytes: &[u8],
    ) -> AttachmentAttempt {
        let protocol = self.attachment_protocol();
        if bytes.len() > protocol.max_bytes(&declaration.content_type)
            || !declaration.unchanged(bytes)
        {
            return AttachmentAttempt {
                result: Err(protocol.invalid_file()),
                ..AttachmentAttempt::default()
            };
        }
        match protocol {
            AttachmentProtocol::NettStandalone => {
                self.nett_upload_attachment(issue, request_key, declaration, bytes)
            }
            AttachmentProtocol::SubspaceFiles => AttachmentAttempt::direct(
                self.upload_subspace_media(issue, declaration, bytes, false),
            ),
        }
    }

    /// Completes a standalone transfer whose bytes may have been stored.
    /// `None` means it was refused for good and nothing was stored.
    pub fn complete_issue_attachment(
        &self,
        issue: &str,
        transfer: &str,
        declaration: &ImageDeclaration,
    ) -> Result<Option<IssueMedia>, UploadError> {
        if !self.attachment_protocol().checkable_uploads() {
            return Err(UploadError::Checking);
        }
        self.nett_complete_attachment(issue, transfer, declaration)
    }

    /// Cancels a standalone reservation that was not completed; best effort.
    pub fn cancel_issue_attachment(&self, issue: &str, transfer: &str) {
        if self.attachment_protocol().checkable_uploads() {
            self.nett_cancel_attachment(issue, transfer);
        }
    }

    /// An image or file for a comment draft. NETT keeps it as managed media
    /// for the draft `draft`, which the comment claims when it is posted;
    /// Subspace API stores it as an issue attachment. `request_key` lets a
    /// check find this upload again.
    pub fn upload_comment_media(
        &self,
        issue: &str,
        (draft, request_key): (&str, &str),
        declaration: &ImageDeclaration,
        bytes: &[u8],
    ) -> Result<IssueMedia, UploadError> {
        if !declaration.unchanged(bytes) {
            return Err(UploadError::InvalidImage);
        }
        if self.backend == crate::Backend::Nett {
            return self.nett_upload_comment_media(issue, draft, request_key, declaration, bytes);
        }
        self.upload_attachment(issue, declaration, bytes)
    }

    pub fn delete_media(&self, media: &IssueMedia) -> Result<(), UploadError> {
        refuse_evidence(media)?;
        if let AttachmentProtocol::NettStandalone = self.attachment_protocol() {
            return self.nett_delete_media(media);
        }
        if !self.backend_supports_uploads() {
            return Err(UploadError::Cleanup);
        }
        let (method, path) = if media.kind == "image" {
            (
                "POST",
                vec!["issues", "media", media.media_id.as_str(), "delete"],
            )
        } else {
            (
                "DELETE",
                vec!["issues", "attachments", media.media_id.as_str()],
            )
        };
        let url = self
            .endpoint(&path, &[])
            .map_err(|_| UploadError::Removed)?;
        let response = self.media_write(method, &url, "application/json", b"{}")?;
        transport::read_json::<bool>(response)
            .map(|_| ())
            .map_err(|_| UploadError::Cleanup)
    }

    pub(crate) fn restore_attachment(
        &self,
        issue: &str,
        media: &IssueMedia,
    ) -> Result<(), UploadError> {
        refuse_evidence(media)?;
        let url = self
            .endpoint(
                &["issues", issue, "attachments", &media.media_id, "restore"],
                &[],
            )
            .map_err(|_| UploadError::Removed)?;
        let response = self.media_write("POST", &url, "application/json", b"{}")?;
        transport::read_json::<bool>(response)
            .map(|_| ())
            .map_err(|_| UploadError::Checking)
    }

    pub(crate) fn remove_issue_attachment(&self, media: &IssueMedia) -> Result<(), UploadError> {
        refuse_evidence(media)?;
        if let AttachmentProtocol::NettStandalone = self.attachment_protocol() {
            return self.nett_delete_media(media);
        }
        let url = self
            .endpoint(&["issues", "attachments", &media.media_id, "remove"], &[])
            .map_err(|_| UploadError::Removed)?;
        let response = self.media_write("POST", &url, "application/json", b"{}")?;
        transport::read_json::<bool>(response)
            .map(|_| ())
            .map_err(|_| UploadError::Checking)
    }
}

fn refuse_evidence(media: &IssueMedia) -> Result<(), UploadError> {
    if matches!(media.binding, MediaBinding::IssueEvidence { .. }) {
        return Err(UploadError::UnsupportedFile);
    }
    Ok(())
}

impl AttachmentAttempt {
    /// A direct POST has no reservation. Only an indeterminate response
    /// leaves a failed attempt whose file might already be on the issue.
    fn direct(result: Result<IssueMedia, UploadError>) -> Self {
        Self {
            bytes_sent: matches!(
                result,
                Err(UploadError::Checking | UploadError::Unclear { .. })
            ),
            result,
            transfer: None,
        }
    }
}
