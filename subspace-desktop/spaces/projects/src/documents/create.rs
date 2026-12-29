//! Making a document: in the project, or under one of its pages.

use gpui_kit::{Context, Window};
use subspace_api_client::{
    Client, Error,
    documents::{DocumentWriteError, NewProjectDocument, TemplateTarget},
};
use subspace_framework::dashboard::{DashboardEvent, Toast};

use super::form::{Form, Parent, Place, Text};
use super::start::{Offered, Start};
use crate::{Projects, requests::ProjectScope, search::Home};

fn send(
    client: &Client,
    project: &str,
    place: Place,
    text: Text,
) -> Result<(), DocumentWriteError> {
    let Text {
        title,
        content,
        type_id,
        template,
    } = text;
    if let Some((id, copy_type)) = template {
        let target = match &place {
            Place::Under(p) => TemplateTarget::Child {
                home: p.home.as_ref(),
                parent: &p.id,
            },
            Place::Project { version, .. } => TemplateTarget::Project {
                id: project,
                version: *version,
            },
        };
        return client
            .create_document_from_template(target, &title, &id, copy_type.as_deref())
            .map(drop);
    }
    match place {
        Place::Project { version, .. } => {
            let document = NewProjectDocument {
                title,
                content,
                version,
                type_id,
            };
            client.create_project_document(project, &document)
        }
        Place::Under(parent) => {
            let page = client.create_document_page(
                parent.home.as_ref(),
                &parent.id,
                &title,
                &content,
                type_id.as_deref(),
            );
            page.map(drop)
        }
    }
}

// qual:allow(coupling, oi) reason: "The Space binds a new document to its account and project, and its form holds every move."
impl Projects {
    pub(super) fn new_document(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let list = self.documents.list.as_ref();
        if let Some(list) = list.filter(|list| list.can_change_references) {
            let place = Place::project(list.version);
            self.open_form(place, window, cx);
        }
    }

    pub(super) fn new_child_page(
        &mut self,
        parent: Parent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.editing_held() {
            self.open_form(Place::Under(parent), window, cx);
        }
    }

    /// Reads what the form offers, then shows it where the person asked for it.
    fn open_form(&mut self, place: Place, window: &mut Window, cx: &mut Context<Self>) {
        let Some(scope) = ProjectScope::selected(self) else {
            return;
        };
        self.documents.error = None;
        self.documents.uncertain = false;
        let from = self.shown_document();
        self.documents.task = Some(scope.spawn_in(
            {
                let place = place.clone();
                move |client, project| {
                    let home = match place {
                        Place::Under(p) => p.home,
                        _ => Home::Project(project),
                    };
                    let offered = Offered::read(&client, &home, false);
                    Ok::<_, Error>((home, offered))
                }
            },
            move |this, types, window, cx| {
                this.documents.task = None;
                cx.notify();
                // An open form holds every move and takes the keyboard, so it
                // must not open out of sight or over another Space.
                let there = this.shown_document() == from && this.milestone_pages.detail.is_none();
                if !this.active || !there || this.editing_held() {
                    return;
                }
                let (home, offered) = types.unwrap_or_else(|error| {
                    (
                        Home::Project(String::new()),
                        Offered {
                            types: Err(error),
                            templates: None,
                        },
                    )
                });
                let types = match &offered.types {
                    Ok(list) => Some(list.as_slice()),
                    Err(Error::NotFound) => None,
                    Err(error) => {
                        this.documents.error =
                            Some(format!("Couldn’t load document types. {error}"));
                        None
                    }
                };
                let mut form = Form::new(place, types, window, cx);
                form.start = Start::new(home, offered);
                this.documents.form = Some(form);
            },
            window,
            cx,
        ));
        cx.notify();
    }

    /// The ID of the open document that the pane shows.
    fn shown_document(&self) -> Option<String> {
        let document = self.documents.open.active()?;
        Some(document.row.id.clone())
    }

    pub(super) fn cancel_form(&mut self, cx: &mut Context<Self>) {
        self.documents.form = None;
        self.documents.error = None;
        self.reread_section(cx);
        cx.notify();
    }

    pub(super) fn create_document(&mut self, cx: &mut Context<Self>) {
        if self.documents.uncertain || self.documents.busy() {
            return;
        }
        let form = self.documents.form.as_mut();
        let Some(form) = form.filter(|form| !form.waits()) else {
            return;
        };
        form.checking = None;
        if form.withdrawn {
            form.withdrawn = false;
            self.documents.error = None;
            cx.notify();
            return;
        }
        let text = match form.text(cx) {
            Ok(text) => text,
            Err(error) => {
                self.documents.error = Some(error.to_owned());
                cx.notify();
                return;
            }
        };
        let under = form.parent().map(|parent| parent.id.clone());
        let copying = text.template.is_some();
        let place = form.place.clone();
        self.documents.writing = true;
        self.document_io(
            move |client, project| send(&client, &project, place, text),
            move |this, result, cx| match result {
                Ok(()) => this.document_created(under, cx),
                Err(error) => {
                    if error.is_conflict()
                        && let Some(form) = this.documents.form.as_mut()
                    {
                        form.refused();
                    }
                    this.documents.uncertain = matches!(error, DocumentWriteError::Unconfirmed);
                    this.documents.error = Some(error.to_string());
                    if copying && !this.documents.uncertain {
                        this.read_start(cx);
                    }
                }
            },
            cx,
        );
    }

    /// Shows the new document in its place, under `parent` if it has one.
    fn document_created(&mut self, parent: Option<String>, cx: &mut Context<Self>) {
        self.documents.form = None;
        cx.emit(DashboardEvent::Toast(Toast::info("Document created.")));
        self.read_record(cx);
        if let Some(parent) = parent {
            self.reread_document(parent.clone(), None, cx);
            self.open_pages.insert(parent);
        }
        self.reread_section(cx);
    }
}
