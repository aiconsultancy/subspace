//! Live invalidations for document views, independent of the selected issue.

use std::collections::BTreeSet;

use crate::{
    Backend, Client, Error,
    backend::Feature,
    live::{Record, Updates, follow_updates},
};

pub use crate::live::{DocumentAction, DocumentChanged};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentUpdate {
    Changed(DocumentChanged),
    /// Updates may have been missed while the stream was closed.
    Resumed,
    /// Recheck access to the open document and visible lists.
    AccessChanged,
}

/// Live hints for visible documents. Dropping it stops the stream.
pub type DocumentUpdates = Updates<DocumentUpdate>;

// qual:allow(coupling, oi) reason: "Document updates use the existing stream and the selected server's feature checks."
impl Client {
    /// Follows visible document changes. Any readable project, by key or ID,
    /// opens the stream. Document hints can be for documents outside that project.
    // qual:api — for the Projects Space document views.
    pub fn follow_document_updates(&self, project: &str) -> Result<Option<DocumentUpdates>, Error> {
        if !self.live || !self.document_stream_available()? {
            return Ok(None);
        }
        let projects = BTreeSet::from([project.to_owned()]);
        Ok(follow_updates(self, projects, document_update))
    }

    fn document_stream_available(&self) -> Result<bool, Error> {
        if self.service() == Backend::Nett && !self.nett_serves(Feature::Updates)? {
            return Ok(false);
        }
        Ok(self.supports_document_comments()? || self.supports_document_nesting()?)
    }
}

fn document_update(record: Record) -> Option<DocumentUpdate> {
    match record {
        Record::Ready => Some(DocumentUpdate::Resumed),
        Record::DocumentChanged(hint) => Some(DocumentUpdate::Changed(hint)),
        Record::AccessChanged => Some(DocumentUpdate::AccessChanged),
        _ => None,
    }
}
