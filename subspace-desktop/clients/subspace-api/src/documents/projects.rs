use serde::Deserialize;
use serde_json::{Value, json};
use ureq::http::StatusCode;

use super::{
    DocumentHome, DocumentWriteError,
    requests::{Request, WriteMethod},
};
use crate::{Backend, Client, Error, model::Page};

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocument {
    pub id: String,
    pub title: String,
    pub revision_number: u32,
    pub archived_at: Option<String>,
    pub document_type: Option<DocumentType>,
    #[serde(default, alias = "lastSavedAt")]
    pub last_edited_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, alias = "alreadyAttached")]
    pub already_referenced: bool,
    /// Its version, from a service with the shared document rows.
    #[serde(default)]
    pub version: Option<u32>,
    /// Where it lives, from a service with the shared document rows.
    #[serde(default)]
    pub home: Option<DocumentHome>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocuments {
    pub version: u32,
    pub can_change_references: bool,
    pub items: Vec<ProjectDocument>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentType {
    pub id: String,
    pub name: String,
    pub is_active: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DocumentTypeRow {
    #[serde(flatten)]
    pub choice: DocumentType,
    pub version: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentTypes {
    pub items: Vec<DocumentTypeRow>,
    pub can_manage: bool,
    pub next_cursor: Option<String>,
}

pub struct NewProjectDocument {
    pub title: String,
    pub content: String,
    pub version: u32,
    pub type_id: Option<String>,
}

pub enum TypeChange {
    Add(String),
    Rename(DocumentTypeRow, String),
    SetActive(DocumentTypeRow, bool),
}

// qual:allow(coupling, oi) reason: "The document transport uses the Client's existing authenticated request boundary."
impl Client {
    pub fn recent_project_documents(&self, project: &str) -> Result<Vec<ProjectDocument>, Error> {
        const RECENT_COUNT: usize = 10;
        let recent: Page<ProjectDocument> = self.read_documents(Request {
            path: vec!["document-references", "project", project],
            query: vec![("limit".into(), RECENT_COUNT.to_string())],
            ..Default::default()
        })?;
        Ok(recent.items.into_iter().take(RECENT_COUNT).collect())
    }

    /// The documents linked to a project, or the ones that can be linked to
    /// it, whose title contains `search`.
    pub fn search_project_documents(
        &self,
        project: &str,
        candidates: bool,
        cursor: Option<&str>,
        search: &str,
    ) -> Result<ProjectDocuments, Error> {
        let mut path = vec!["document-references", "project", project];
        if candidates {
            path.push("candidates");
        }
        // NETT keeps its own order, by last save.
        let mut query = vec![("sort".into(), "title".into())];
        query.extend(cursor.map(|cursor| ("cursor".into(), cursor.into())));
        let search = search.trim();
        if !search.is_empty() {
            query.push(("query".into(), search.into()));
        }
        self.read_documents(Request {
            path,
            query,
            ..Default::default()
        })
    }

    pub fn project_issue_documents(
        &self,
        project: &str,
        cursor: Option<&str>,
        search: &str,
    ) -> Result<crate::model::Page<super::ProjectIssueDocument>, Error> {
        self.current()?;
        if self.service() != Backend::Subspace {
            return Err(Error::NotFound);
        }
        let mut query = Vec::new();
        if let Some(cursor) = cursor {
            query.push(("cursor".into(), cursor.to_owned()));
        }
        if !search.trim().is_empty() {
            query.push(("q".into(), search.trim().to_owned()));
        }
        let result = self.get(&["projects", project, "issue-documents"], &query)?;
        self.current()?;
        Ok(result)
    }

    pub fn create_project_document(
        &self,
        project: &str,
        input: &NewProjectDocument,
    ) -> Result<(), DocumentWriteError> {
        let mut body = json!({
            "title": input.title,
            "content": input.content,
            "referenceContext": {
                "target": { "kind": "project", "id": project }, "version": input.version,
            },
        });
        if let Some(type_id) = &input.type_id {
            body["documentTypeId"] = json!(type_id);
        }
        let request = Request {
            path: vec!["documents"],
            body,
            project: Some(project),
            ..Default::default()
        };
        self.write_project_documents(project, input.version, request, StatusCode::CREATED)
    }

    pub fn change_project_document_reference(
        &self,
        project: &str,
        document: &str,
        version: u32,
        attach: bool,
    ) -> Result<(), DocumentWriteError> {
        let action = if attach { "add" } else { "remove" };
        let request = Request {
            path: vec!["document-references", "project", project, action],
            body: json!({"version": version, "documentIds": [document]}),
            ..Default::default()
        };
        self.write_project_documents(project, version, request, StatusCode::OK)
    }

    /// Sends a write that carries the project's version. A refusal for a
    /// stale version has no code, so a conflict reads the project again.
    fn write_project_documents(
        &self,
        project: &str,
        version: u32,
        request: Request<'_>,
        success: StatusCode,
    ) -> Result<(), DocumentWriteError> {
        let result = self.write_documents::<Value>(request, success, WriteMethod::Post);
        if result.as_ref().is_err_and(DocumentWriteError::is_conflict) {
            let page = self.search_project_documents(project, false, None, "");
            self.current()?;
            if page.is_ok_and(|page| page.version != version) {
                return Err(DocumentWriteError::ProjectChanged);
            }
        }
        result.map(drop)
    }

    pub fn all_document_types(&self, retired: bool) -> Result<DocumentTypes, Error> {
        let read = |cursor: Option<String>| -> Result<DocumentTypes, Error> {
            let mut query = vec![("includeRetired".to_owned(), retired.to_string())];
            query.extend(cursor.map(|cursor| ("cursor".into(), cursor)));
            self.read_documents(Request {
                path: vec!["document-types"],
                query,
                ..Default::default()
            })
        };
        let mut page = read(None)?;
        let mut seen = std::collections::HashSet::new();
        while let Some(cursor) = page.next_cursor.take() {
            if !seen.insert(cursor.clone()) {
                return Err(Error::InvalidResponse);
            }
            let mut next = read(Some(cursor))?;
            page.items.append(&mut next.items);
            page.next_cursor = next.next_cursor;
            page.can_manage = next.can_manage;
        }
        Ok(page)
    }

    pub fn change_document_type(
        &self,
        change: TypeChange,
    ) -> Result<DocumentTypeRow, DocumentWriteError> {
        let (row, body) = match change {
            TypeChange::Add(name) => (None, json!({"name": name})),
            TypeChange::Rename(row, name) => {
                let body = json!({"version": row.version, "name": name});
                (Some(row), body)
            }
            TypeChange::SetActive(row, active) => {
                let body = json!({"version": row.version, "isActive": active});
                (Some(row), body)
            }
        };
        let mut path = vec!["document-types"];
        path.extend(row.as_ref().map(|row| row.choice.id.as_str()));
        let (success, method) = if row.is_some() {
            (StatusCode::OK, WriteMethod::Put)
        } else {
            (StatusCode::CREATED, WriteMethod::Post)
        };
        self.write_documents(
            Request {
                path,
                body,
                ..Default::default()
            },
            success,
            method,
        )
    }
}
