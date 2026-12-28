//! The signed-in person's ordered document favourites.

use serde_json::json;

use super::{
    DocumentPage, DocumentPosition, DocumentWriteError,
    requests::{Request, WriteMethod},
};
use crate::{Client, Error, PageRequest, backend::Feature, model::Page, transport::PAGE_SIZE};

const FEATURE: Option<Feature> = Some(Feature::DocumentFavourites);

// qual:allow(coupling, oi) reason: "Favourites use the account-scoped document transport and the same rows and positions as pages."
impl Client {
    // qual:api — for the Projects Space document views.
    pub fn supports_document_favourites(&self) -> Result<bool, Error> {
        self.supports_document_feature(Feature::DocumentFavourites)
    }

    // qual:api — for the Projects Space document views.
    pub fn document_favourites(&self, page: &PageRequest) -> Result<Page<DocumentPage>, Error> {
        self.read_documents(Request {
            path: vec!["me", "document-favourites"],
            query: page.parameters(PAGE_SIZE)?,
            feature: FEATURE,
            ..Default::default()
        })
    }

    /// Adds the document at the end or keeps its place if already present.
    /// Use a position to add or move it explicitly.
    // qual:api — for the Projects Space document views.
    pub fn set_document_favourite(
        &self,
        document: &str,
        position: Option<DocumentPosition<'_>>,
    ) -> Result<(), DocumentWriteError> {
        let body = position.map_or_else(|| json!({}), |place| json!({"position": place.payload()}));
        self.write_document_empty(
            Request {
                path: vec!["me", "document-favourites", document],
                body,
                feature: FEATURE,
                ..Default::default()
            },
            WriteMethod::Put,
        )
    }

    // qual:api — for the Projects Space document views.
    pub fn remove_document_favourite(&self, document: &str) -> Result<(), DocumentWriteError> {
        self.write_document_empty(
            Request {
                path: vec!["me", "document-favourites", document],
                feature: FEATURE,
                ..Default::default()
            },
            WriteMethod::Delete,
        )
    }
}
