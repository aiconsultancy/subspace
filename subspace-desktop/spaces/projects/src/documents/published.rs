//! A document's published text, with all that the service says of it.

use std::fmt::Display;

use gpui_kit::Context;
use subspace_api_client::{
    Client, Error,
    documents::{CoreDocument, DocumentContent, DocumentTarget},
};
use subspace_framework::dashboard::rich::RichText;

use super::prepared::Prepared;
use crate::Projects;

pub(crate) struct Published {
    source: Source,
    /// Its text, made ready for drawing.
    text: Prepared,
}

enum Source {
    /// From a server without the shared document routes, which has no
    /// revisions, uses or edits to offer.
    Text(DocumentContent),
    Record(Box<CoreDocument>),
}

impl Source {
    fn read(client: &Client, project: String, document: String) -> Result<Self, Error> {
        if client.supports_core_documents()? {
            let record = client.read_document_with_access(&document)?;
            return Ok(Self::Record(Box::new(record)));
        }
        let target = DocumentTarget::Project { project, document };
        client.read_document(&target).map(Self::Text)
    }
}

impl Published {
    fn new(source: Source) -> Self {
        Self {
            source,
            text: Prepared::default(),
        }
    }

    #[cfg(test)]
    pub(super) fn from_text(text: DocumentContent) -> Self {
        Self::new(Source::Text(text))
    }

    pub(super) fn from_record(record: Box<CoreDocument>) -> Self {
        Self::new(Source::Record(record))
    }

    pub(super) fn read(client: &Client, project: String, document: String) -> Result<Self, Error> {
        Source::read(client, project, document).map(Self::new)
    }

    pub(super) fn title(&self) -> &str {
        match &self.source {
            Source::Text(text) => &text.title,
            Source::Record(record) => &record.title,
        }
    }

    pub(super) fn content(&self) -> &str {
        match &self.source {
            Source::Text(text) => &text.content,
            Source::Record(record) => &record.content,
        }
    }

    pub(super) fn revision(&self) -> u32 {
        match &self.source {
            Source::Text(text) => text.revision,
            Source::Record(record) => record.revision_number,
        }
    }

    pub(super) fn record(&self) -> Option<&CoreDocument> {
        match &self.source {
            Source::Text(_) => None,
            Source::Record(record) => Some(record),
        }
    }

    pub(super) fn draw(&self, id: impl Display, cx: &Context<Projects>) -> RichText {
        let text = self.text.draw(id, || self.content().to_owned());
        match self.source {
            Source::Record(_) => super::linked::with_document_links(text, cx),
            Source::Text(_) => text,
        }
    }
}
