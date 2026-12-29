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

/// Where a copy goes. A project form checks the version it opened on.
#[derive(Clone, Copy)]
pub enum TemplateTarget<'a> {
    Project {
        id: &'a str,
        version: u32,
    },
    Initiative(&'a str),
    Child {
        home: DocumentHomeRef<'a>,
        parent: &'a str,
    },
}

impl TemplateTarget<'_> {
    fn home(self) -> serde_json::Value {
        match self {
            Self::Project { id, .. } => DocumentHomeRef::Project(id),
            Self::Initiative(id) => DocumentHomeRef::Initiative(id),
            Self::Child { home, .. } => home,
        }
        .payload()
    }
}

// qual:allow(coupling, oi) reason: "Template operations share the scoped document transport and page requests."
impl Client {
    pub fn supports_document_templates(&self) -> Result<bool, Error> {
        self.supports_document_feature(Feature::DocumentTemplates)
    }

    /// Lists templates applicable to a home.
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
    pub fn create_document_from_template(
        &self,
        target: TemplateTarget<'_>,
        title: &str,
        template: &str,
        type_id: Option<&str>,
    ) -> Result<CoreDocument, DocumentWriteError> {
        let mut body = json!({"title": title, "home": target.home(), "templateId": template});
        if let TemplateTarget::Project { id, version } = target {
            body["referenceContext"] =
                json!({"target":{"kind":"project","id":id},"version":version});
        }
        // Keep the type shown in the form, including an explicit no type.
        body["documentTypeId"] = json!(type_id);
        if let TemplateTarget::Child { parent, .. } = target {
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
