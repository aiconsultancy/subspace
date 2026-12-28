//! Templates offered when creating a document in a home.

use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::json;
use ureq::http::StatusCode;

use super::{
    CoreDocument, DocumentHomeRef, DocumentWriteError,
    requests::{Request, WriteMethod},
};
use crate::{Client, Error, PageRequest, backend::Feature, model::Page, transport::PAGE_SIZE};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TemplateHome {
    Organisation,
    Project {
        #[serde(rename = "projectId")]
        project_id: String,
    },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentTemplateRow {
    pub id: String,
    pub home: TemplateHome,
    pub title: String,
    pub document_type_id: Option<String>,
    pub updated_at: DateTime<Utc>,
}

const FEATURE: Option<Feature> = Some(Feature::DocumentTemplates);

// qual:allow(coupling, oi) reason: "Template operations share the scoped document transport and page requests."
impl Client {
    // qual:api — for the Projects Space document views.
    pub fn supports_document_templates(&self) -> Result<bool, Error> {
        self.supports_document_feature(Feature::DocumentTemplates)
    }

    /// Lists templates applicable to a home.
    // qual:api — for the Projects Space document views.
    pub fn document_templates(
        &self,
        home: DocumentHomeRef<'_>,
        page: &PageRequest,
    ) -> Result<Page<DocumentTemplateRow>, Error> {
        let mut query = page.parameters(PAGE_SIZE)?;
        query.extend(home.filters());
        self.read_documents(Request {
            path: vec!["document-templates"],
            query,
            feature: FEATURE,
            ..Default::default()
        })
    }

    /// Copies the chosen template's text and type into a new document.
    // qual:api — for the Projects Space document views.
    pub fn create_document_from_template(
        &self,
        home: DocumentHomeRef<'_>,
        parent: Option<&str>,
        title: &str,
        template: &str,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let mut body = json!({"title": title, "home": home.payload(), "templateId": template});
        if let Some(parent) = parent {
            if !self.supports_document_nesting()? {
                return Err(Error::Unsupported.into());
            }
            body["parentId"] = json!(parent);
        }
        self.write_core_document(
            Request {
                path: vec!["documents"],
                body,
                feature: FEATURE,
                ..Default::default()
            },
            StatusCode::CREATED,
            WriteMethod::Post,
        )
    }
}
