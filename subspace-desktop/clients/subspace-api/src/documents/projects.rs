use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use ureq::http::StatusCode;

use crate::{Backend, Client, Error, projects::PlanningWriteError, transport};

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
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectDocuments {
    pub version: u32,
    pub can_change_references: bool,
    pub can_create: Option<bool>,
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
        #[derive(Deserialize)]
        struct Recent {
            items: Vec<ProjectDocument>,
        }
        self.current()?;
        let mut path = self.project_document_path(project);
        let query = [("limit".into(), RECENT_COUNT.to_string())];
        let recent: Recent = match self.service() {
            Backend::Subspace => {
                path.push("recent");
                self.get(&path, &[])?
            }
            Backend::Nett => self.get(&path, &query)?,
        };
        self.current()?;
        Ok(recent.items.into_iter().take(RECENT_COUNT).collect())
    }

    pub fn project_documents(
        &self,
        project: &str,
        candidates: bool,
        cursor: Option<&str>,
    ) -> Result<ProjectDocuments, Error> {
        self.document_page(project, candidates, cursor, "")
    }

    pub fn search_project_documents(
        &self,
        project: &str,
        candidates: bool,
        cursor: Option<&str>,
        title: &str,
    ) -> Result<ProjectDocuments, Error> {
        if title.trim().is_empty() {
            return self.project_documents(project, candidates, cursor);
        }
        self.document_page(project, candidates, cursor, title)
    }

    fn document_page(
        &self,
        project: &str,
        candidates: bool,
        cursor: Option<&str>,
        title: &str,
    ) -> Result<ProjectDocuments, Error> {
        self.current()?;
        let mut path = self.project_document_path(project);
        if candidates {
            path.push("candidates");
        }
        let mut query: Vec<_> = cursor
            .map(|cursor| ("cursor".into(), cursor.into()))
            .into_iter()
            .collect();
        let title = title.trim();
        if !title.is_empty() {
            query.push(("q".into(), title.to_owned()));
        }
        let result = self.get(&path, &query)?;
        self.current()?;
        Ok(result)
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
    ) -> Result<ProjectDocument, PlanningWriteError> {
        let mut body = json!({ "title": input.title, "content": input.content });
        if let Some(type_id) = &input.type_id {
            body["documentTypeId"] = json!(type_id);
        }
        match self.service() {
            Backend::Subspace => {
                body["version"] = json!(input.version);
                self.document_write(
                    &["projects", project, "documents"],
                    &body,
                    StatusCode::CREATED,
                    false,
                )
            }
            Backend::Nett => {
                #[derive(Deserialize)]
                struct Created {
                    document: ProjectDocument,
                }
                body["referenceContext"] = json!({
                    "target": { "kind": "project", "id": project }, "version": input.version,
                });
                self.document_write::<Created>(&["documents"], &body, StatusCode::CREATED, false)
                    .map(|created| created.document)
            }
        }
    }

    pub fn change_project_document_reference(
        &self,
        project: &str,
        document: &str,
        version: u32,
        attach: bool,
    ) -> Result<(), PlanningWriteError> {
        let mut path = self.project_document_path(project);
        path.push(match (self.service(), attach) {
            (Backend::Subspace, true) => "attach",
            (Backend::Subspace, false) => "detach",
            (Backend::Nett, true) => "add",
            (Backend::Nett, false) => "remove",
        });
        self.document_write::<Value>(
            &path,
            &json!({"version": version, "documentIds": [document]}),
            StatusCode::OK,
            false,
        )
        .map(|_| ())
    }

    pub fn document_types(
        &self,
        retired: bool,
        cursor: Option<&str>,
    ) -> Result<DocumentTypes, Error> {
        self.current()?;
        let mut query = vec![("includeRetired".to_owned(), retired.to_string())];
        query.extend(cursor.map(|cursor| ("cursor".into(), cursor.into())));
        let result = self.get(&[self.document_type_route()], &query)?;
        self.current()?;
        Ok(result)
    }

    pub fn all_document_types(&self, retired: bool) -> Result<DocumentTypes, Error> {
        let mut page = self.document_types(retired, None)?;
        let mut seen = std::collections::HashSet::new();
        while let Some(cursor) = page.next_cursor.take() {
            if !seen.insert(cursor.clone()) {
                return Err(Error::InvalidResponse);
            }
            let mut next = self.document_types(retired, Some(&cursor))?;
            page.items.append(&mut next.items);
            page.next_cursor = next.next_cursor;
            page.can_manage = next.can_manage;
        }
        Ok(page)
    }

    pub fn change_document_type(
        &self,
        change: TypeChange,
    ) -> Result<DocumentTypeRow, PlanningWriteError> {
        let resource = self.document_type_route();
        match change {
            TypeChange::Add(name) => self.document_write(
                &[resource],
                &json!({"name": name}),
                StatusCode::CREATED,
                false,
            ),
            TypeChange::Rename(row, name) => self.document_write(
                &[resource, &row.choice.id],
                &json!({"version": row.version, "name": name}),
                StatusCode::OK,
                true,
            ),
            TypeChange::SetActive(row, active) => self.document_write(
                &[resource, &row.choice.id],
                &json!({"version": row.version, "isActive": active}),
                StatusCode::OK,
                true,
            ),
        }
    }

    fn project_document_path<'a>(&self, project: &'a str) -> Vec<&'a str> {
        match self.service() {
            Backend::Subspace => vec!["projects", project, "documents"],
            Backend::Nett => vec!["document-references", "project", project],
        }
    }

    fn document_type_route(&self) -> &'static str {
        match self.service() {
            Backend::Subspace => "project-document-types",
            Backend::Nett => "document-types",
        }
    }

    fn document_write<T: DeserializeOwned>(
        &self,
        path: &[&str],
        body: &Value,
        success: StatusCode,
        update: bool,
    ) -> Result<T, PlanningWriteError> {
        self.current()?;
        let url = self.endpoint(path, &[])?;
        let response = if update {
            transport::put_json(self, &url, body, transport::READ_TIMEOUT)
        } else {
            transport::post_json(self, &url, body, transport::READ_TIMEOUT)
        }
        .map_err(|_| PlanningWriteError::Unconfirmed)?;
        self.current()?;
        if response.status() == success {
            return self
                .read(response)
                .map_err(|_| PlanningWriteError::Unconfirmed);
        }
        if transport::is_access_challenge(&response) {
            return Err(Error::SignInNeeded.into());
        }
        Err(match response.status().as_u16() {
            400 | 422 => PlanningWriteError::Invalid,
            401 => Error::SignInNeeded.into(),
            403 => PlanningWriteError::Forbidden,
            404 => Error::NotFound.into(),
            409 => PlanningWriteError::Conflict,
            _ => PlanningWriteError::Unconfirmed,
        })
    }
}
