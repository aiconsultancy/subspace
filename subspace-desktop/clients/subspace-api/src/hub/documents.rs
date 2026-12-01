use super::{Hub, lock};
use crate::{
    Error,
    documents::{DocumentContent, DocumentSummary, DocumentTarget},
    model::Page,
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
    pub fn read_document(&self, target: &DocumentTarget) -> Result<DocumentContent, Error> {
        if !lock(&self.0.state).is_running() {
            return Err(Error::SignInNeeded);
        }
        self.0.client.read_document(target)
    }
}
