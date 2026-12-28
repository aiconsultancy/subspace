//! A document's published text, with all that the service says of it.

use subspace_api_client::{
    Client, Error,
    documents::{CoreDocument, DocumentContent, DocumentTarget},
};

pub(crate) enum Published {
    /// From a server without the shared document routes, which has no
    /// revisions, uses or edits to offer.
    Text(DocumentContent),
    Record(Box<CoreDocument>),
}

impl Published {
    pub(super) fn read(client: &Client, project: String, document: String) -> Result<Self, Error> {
        if client.supports_core_documents()? {
            let record = client.read_core_document(&document)?;
            return Ok(Self::Record(Box::new(record)));
        }
        let target = DocumentTarget::Project { project, document };
        client.read_document(&target).map(Self::Text)
    }

    pub(super) fn title(&self) -> &str {
        match self {
            Self::Text(text) => &text.title,
            Self::Record(record) => &record.title,
        }
    }

    pub(super) fn content(&self) -> &str {
        match self {
            Self::Text(text) => &text.content,
            Self::Record(record) => &record.content,
        }
    }

    pub(super) fn revision(&self) -> u32 {
        match self {
            Self::Text(text) => text.revision,
            Self::Record(record) => record.revision_number,
        }
    }

    pub(super) fn record(&self) -> Option<&CoreDocument> {
        match self {
            Self::Text(_) => None,
            Self::Record(record) => Some(record),
        }
    }
}
