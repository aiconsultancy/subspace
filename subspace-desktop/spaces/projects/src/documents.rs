mod catalogue;
mod form;
mod linked;
mod reader;
mod recent;
pub(crate) mod settings;
mod view;

pub(crate) use recent::Recent;
pub(crate) use view::render;

use gpui_kit::{AppContext as _, Context, ScrollHandle, Task, Window};
use subspace_api_client::{
    Client, Error,
    documents::{DocumentContent, DocumentTarget, ProjectDocuments},
    projects::PlanningWriteError,
    signed_in_generation,
};
use subspace_framework::dashboard::{DashboardEvent, ReturnLocation, Toast};

use crate::{
    Projects, Tab,
    requests::{ProjectScope, transient_read},
};

#[derive(Default)]
pub(crate) struct Documents {
    pub(crate) recent: Recent,
    search: Option<gpui_kit::Entity<gpui_kit::component::input::InputState>>,
    title: String,
    issues: bool,
    matches: Option<
        subspace_api_client::model::Page<subspace_api_client::documents::ProjectIssueDocument>,
    >,
    list: Option<ProjectDocuments>,
    candidates: Option<ProjectDocuments>,
    choosing: bool,
    form: Option<form::Form>,
    pub(crate) reader: Option<DocumentContent>,
    pub(crate) reader_scroll: ScrollHandle,
    pub(crate) error: Option<String>,
    task: Option<Task<()>>,
    writing: bool,
    uncertain: bool,
}

impl Documents {
    pub(crate) fn busy(&self) -> bool {
        self.task.is_some()
    }

    pub(crate) fn stays_open(&self) -> bool {
        self.form.is_some() || (self.writing && self.busy())
    }

    fn failed_page(&mut self, candidates: bool, error: Error) {
        match error {
            error if transient_read(error) => {}
            _ if candidates => self.candidates = None,
            Error::Forbidden | Error::NotFound => {
                self.close_page();
                self.list = None;
                self.recent = Recent::default();
            }
            _ => self.list = None,
        }
        self.error = Some(error.to_string());
    }

    pub(crate) fn close_page(&mut self) {
        self.reader = None;
        self.candidates = None;
        self.choosing = false;
        self.error = None;
        self.task = None;
        self.uncertain = false;
    }
}

// qual:allow(coupling, oi) reason: "The project owns the scope and task lifetime for its documents panel."
impl Projects {
    pub(super) fn read_catalogue(&mut self, more: bool, cx: &mut Context<Self>) {
        let search = self.documents.title.clone();
        let cursor = self
            .documents
            .matches
            .as_ref()
            .filter(|_| more)
            .and_then(|page| page.next_cursor.clone());
        self.document_io(
            move |client, project| {
                client.project_issue_documents(&project, cursor.as_deref(), &search)
            },
            move |board, result, _| {
                let docs = &mut board.documents;
                match result {
                    Ok(mut page) => {
                        if more && let Some(previous) = docs.matches.as_mut() {
                            previous.items.append(&mut page.items);
                            previous.next_cursor = page.next_cursor;
                        } else {
                            docs.matches = Some(page);
                        }
                    }
                    Err(error) => {
                        if !more || !transient_read(error) {
                            docs.matches = None;
                        }
                        docs.error = Some(error.to_string());
                    }
                }
            },
            cx,
        );
    }

    pub(crate) fn catalogue_place(&self) -> Option<ReturnLocation> {
        if self.tab != crate::Tab::Documents
            || !self.documents.issues
            || self.account != signed_in_generation()
        {
            return None;
        }
        Some(ReturnLocation {
            label: "Documents".into(),
            key: format!(
                "{}{}:{}",
                self.catalogue_prefix(),
                self.selected.as_ref()?,
                self.documents.title
            )
            .into(),
        })
    }

    fn catalogue_prefix(&self) -> String {
        format!("catalogue:{:?}:{}:", self.account, self.access_revision)
    }

    pub(crate) fn return_to_catalogue(
        &mut self,
        key: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        self.follow_account(cx);
        let Some((project, query)) = key
            .strip_prefix(&self.catalogue_prefix())
            .and_then(|tail| tail.split_once(':'))
        else {
            return false;
        };
        if self.editing_held() || !self.visible_projects().any(|row| row.id == project) {
            return false;
        }
        if self
            .catalogue_place()
            .is_some_and(|place| place.key.as_ref() == key)
        {
            return true;
        }
        self.select(project, cx);
        self.documents.close_page();
        self.documents.issues = true;
        self.documents.matches = None;
        self.documents.title = query.to_owned();
        self.documents.search = (!query.is_empty())
            .then(|| crate::editor::input(query, "Search documents", window, cx));
        if self.tab == Tab::Documents {
            self.close_milestone(cx);
            self.show_documents(cx);
        } else {
            self.show_page(crate::navigation::Destination::Page(Tab::Documents), cx);
        }
        true
    }

    #[cfg(test)]
    pub(crate) fn read_fixture_documents(&mut self, cx: &mut Context<Self>) {
        self.document_io(
            |_, _| Err::<(), _>(Error::Network),
            |this, _, _| {
                // Supply the fixture at completion without signing in to any API.
                this.documents.list = Some(ProjectDocuments {
                    version: 1,
                    can_change_references: false,
                    can_create: None,
                    items: vec![subspace_api_client::documents::ProjectDocument {
                        id: "fixture-notes".into(),
                        title: "Fixture notes".into(),
                        revision_number: 1,
                        archived_at: None,
                        document_type: None,
                        last_edited_at: None,
                        already_referenced: false,
                    }],
                    next_cursor: None,
                });
            },
            cx,
        );
    }

    pub(crate) fn show_documents(&mut self, cx: &mut Context<Self>) {
        if self.documents.busy() {
            return;
        }
        if self.documents.issues {
            self.read_catalogue(false, cx);
        } else {
            self.read_documents(false, false, cx);
        }
    }

    fn read_documents(&mut self, candidates: bool, more: bool, cx: &mut Context<Self>) {
        let page = if candidates {
            self.documents.candidates.as_ref()
        } else {
            self.documents.list.as_ref()
        };
        let cursor = more
            .then(|| page.and_then(|page| page.next_cursor.clone()))
            .flatten();
        self.documents.choosing = candidates;
        let title = self.documents.title.clone();
        self.document_io(
            move |client, project| {
                client.search_project_documents(&project, candidates, cursor.as_deref(), &title)
            },
            move |this, result, _| {
                let docs = &mut this.documents;
                match result {
                    Ok(mut page) => {
                        let current = if candidates {
                            &mut docs.candidates
                        } else {
                            &mut docs.list
                        };
                        if more && let Some(previous) = current.as_mut() {
                            if previous.version != page.version {
                                docs.error = Some(
                                    "The project changed. Reload the documents and try again."
                                        .into(),
                                );
                                return;
                            }
                            previous.items.append(&mut page.items);
                            previous.next_cursor = page.next_cursor;
                        } else {
                            if !candidates
                                && page.can_create.unwrap_or(page.can_change_references)
                                && let Some(form) = docs.form.as_mut()
                            {
                                form.version = Some(page.version);
                            }
                            if current.as_ref() != Some(&page) {
                                *current = Some(page);
                            }
                        }
                    }
                    Err(error) => docs.failed_page(candidates, error),
                }
            },
            cx,
        );
    }

    fn new_document(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.documents.list.as_ref() else {
            return;
        };
        if !page.can_create.unwrap_or(page.can_change_references) {
            return;
        }
        let version = page.version;
        let selected = self.selected.clone();
        let account = self.account;
        self.documents.error = None;
        self.documents.uncertain = false;
        let read = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(Error::SignInNeeded);
            }
            client.all_document_types(false)
        });
        self.documents.task = Some(cx.spawn_in(window, async move |this, cx| {
            let types = read.await;
            _ = this.update_in(cx, |this, window, cx| {
                if this.selected != selected
                    || signed_in_generation() != account
                    || this.tab != Tab::Documents
                {
                    return;
                }
                this.documents.task = None;
                let choices = match &types {
                    Ok(list) => Some(list.items.as_slice()),
                    Err(Error::NotFound) => None,
                    Err(error) => {
                        this.documents.error =
                            Some(format!("Couldn’t load document types. {error}"));
                        None
                    }
                };
                this.documents.form = Some(form::Form::new(version, choices, window, cx));
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn create_document(&mut self, cx: &mut Context<Self>) {
        if self.documents.uncertain || self.documents.task.is_some() {
            return;
        }
        let Some(form) = self.documents.form.as_ref() else {
            return;
        };
        let input = match form.payload(cx) {
            Ok(input) => input,
            Err(error) => {
                self.documents.error = Some(error.to_owned());
                cx.notify();
                return;
            }
        };
        self.documents.writing = true;
        self.document_io(
            move |client, project| client.create_project_document(&project, &input),
            |this, result, cx| match result {
                Ok(_) => {
                    this.documents.form = None;
                    this.read_record(cx);
                    this.read_documents(false, false, cx);
                    cx.emit(DashboardEvent::Toast(Toast::info("Document created.")));
                }
                Err(error) => {
                    if matches!(error, PlanningWriteError::Conflict)
                        && let Some(form) = this.documents.form.as_mut()
                    {
                        form.version = None;
                    }
                    this.documents.uncertain = matches!(error, PlanningWriteError::Unconfirmed);
                    this.documents.error = Some(error.to_string());
                }
            },
            cx,
        );
    }

    pub(crate) fn open_project_document(
        &mut self,
        id: String,
        revision: u32,
        cx: &mut Context<Self>,
    ) {
        if self.documents.busy() {
            return;
        }
        self.document_io(
            move |client, project| {
                client.read_document(&DocumentTarget::Project {
                    project,
                    document: id,
                })
            },
            move |this, result, _| match result {
                Ok(content) if content.revision != revision => {
                    this.documents.error = Some(
                        "The revision changed. Reload documents to see the latest version.".into(),
                    );
                }
                Ok(content) => {
                    this.documents.reader_scroll = ScrollHandle::new();
                    this.documents.reader = Some(content);
                }
                Err(error) => this.documents.error = Some(error.to_string()),
            },
            cx,
        );
    }

    fn attach_project_document(&mut self, id: String, cx: &mut Context<Self>) {
        let Some(page) = self.documents.candidates.as_ref() else {
            return;
        };
        if self.documents.writing || self.documents.task.is_some() || !page.can_change_references {
            return;
        }
        let version = page.version;
        self.documents.writing = true;
        self.document_io(
            move |client, project| {
                client.change_project_document_reference(&project, &id, version, true)
            },
            |this, result, cx| match result {
                Ok(()) => {
                    this.read_record(cx);
                    this.read_documents(false, false, cx);
                }
                Err(error) => {
                    this.documents.error = Some(error.to_string());
                    this.documents.candidates = None;
                }
            },
            cx,
        );
    }

    fn document_io<T, E>(
        &mut self,
        work: impl FnOnce(Client, String) -> Result<T, E> + Send + 'static,
        done: impl FnOnce(&mut Self, Result<T, E>, &mut Context<Self>) + 'static,
        cx: &mut Context<Self>,
    ) where
        T: Send + 'static,
        E: From<Error> + Send + 'static,
    {
        let Some(scope) = ProjectScope::selected(self) else {
            return;
        };
        let tab = self.tab;
        self.documents.error = None;
        self.documents.task = Some(scope.spawn(
            work,
            move |this, result, cx| {
                if this.tab == tab {
                    this.documents.task = None;
                    this.documents.writing = false;
                    done(this, result, cx);
                    cx.notify();
                }
            },
            cx,
        ));
        cx.notify();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_documents_refusal_closes_the_reader() {
        let mut docs = Documents {
            reader: Some(DocumentContent {
                issue_id: None,
                title: "Fixture notes".into(),
                content: "Project content".into(),
                revision: 1,
            }),
            ..Documents::default()
        };
        docs.failed_page(false, Error::Network);
        assert!(docs.reader.is_some());
        docs.failed_page(true, Error::Forbidden);
        assert!(docs.reader.is_some());
        docs.failed_page(false, Error::Forbidden);
        assert!(docs.reader.is_none());
    }
}
