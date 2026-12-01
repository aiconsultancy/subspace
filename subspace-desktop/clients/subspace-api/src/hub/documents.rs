use super::{Hub, lock};
use crate::{
    Error,
    documents::{DocumentRead, DocumentSummary, DocumentTarget},
    model::{IssueMedia, Page},
};

impl Hub {
    /// A blocking read for a view task using this Hub's account and organisation.
    pub fn issue_documents(
        &self,
        issue: &str,
        cursor: Option<&str>,
    ) -> Result<Page<DocumentSummary>, Error> {
        if !lock(&self.0.state).is_running() {
            return Err(Error::SignInNeeded);
        }
        self.0.client.issue_documents(issue, cursor)
    }

    /// A blocking read for the reader, independently of the open issue.
    pub fn read_document(&self, target: &DocumentTarget) -> Result<DocumentRead, Error> {
        if !lock(&self.0.state).is_running() {
            return Err(Error::SignInNeeded);
        }
        let document = self.0.client.read_document(target)?;
        let screenshots = self.0.client.document_images(target, &document);
        self.0.client.current()?;
        if matches!(screenshots, Err(Error::SignInNeeded)) {
            return Err(Error::SignInNeeded);
        }
        Ok(DocumentRead {
            document,
            screenshots,
        })
    }

    /// The document reader runs independently of the selected issue.
    pub fn read_document_image(&self, media: &IssueMedia) -> Result<Vec<u8>, Error> {
        if !lock(&self.0.state).is_running() {
            return Err(Error::SignInNeeded);
        }
        self.0.client.current()?;
        let bytes = self
            .0
            .client
            .fetch_image(media, crate::media::MAX_IMAGE_BYTES)?;
        self.0.client.current()?;
        Ok(bytes)
    }
}
