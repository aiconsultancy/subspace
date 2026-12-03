//! Settings navigation for projects and the organisation's document catalogue.
mod fleet_checkout;
mod requests;
mod view;

use gpui_kit::{App, AppContext as _, Context, Task, Window};
use serde_json::{Map, Value};
use subspace_api_client::projects::{PlanningProject, PlanningWriteError};
use subspace_api_client::{Backend, Client, Error, backend, signed_in_generation};
use subspace_framework::dashboard::settings::{BoardSettingsEditor, SettingsEditor};

use crate::documents;

use crate::project_editor::{Form, FormOwner};
use fleet_checkout::FleetCheckout;
use requests::{Change, Listing};

pub(super) fn factory(
    values: Map<String, Value>,
    enabled: bool,
    window: &mut Window,
    cx: &mut App,
) -> SettingsEditor {
    let types = documents::settings::factory(values, enabled, window, cx);
    if backend() != Backend::Subspace {
        return types;
    }
    SettingsEditor::new(cx.new(|cx| {
        let mut settings = ProjectsSettings {
            types,
            enabled,
            account: signed_in_generation(),
            document_types: false,
            fleet_checkout: FleetCheckout::default(),
            archived: false,
            listing: None,
            selected: None,
            form: None,
            task: None,
            error: None,
            archive_confirmation: false,
        };
        settings.reload(window, cx);
        settings
    }))
}

struct ProjectsSettings {
    types: SettingsEditor,
    enabled: bool,
    account: Option<u64>,
    document_types: bool,
    fleet_checkout: FleetCheckout,
    archived: bool,
    listing: Option<Listing>,
    selected: Option<String>,
    form: Option<Box<Form>>,
    task: Option<Task<()>>,
    error: Option<String>,
    archive_confirmation: bool,
}

impl ProjectsSettings {
    fn current(&self) -> Option<&PlanningProject> {
        let selected = self.selected.as_deref()?;
        self.listing
            .as_ref()?
            .projects
            .iter()
            .find(|row| row.id == selected)
    }

    fn select(&mut self, id: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(project) = self
            .form
            .as_ref()
            .and_then(|form| form.workflow_project(cx))
            && let Some(listing) = &mut self.listing
            && let Some(row) = listing.projects.iter_mut().find(|row| row.id == project.id)
            && project.version > row.version
        {
            *row = project.clone();
        }
        self.archive_confirmation = false;
        self.selected = id;
        self.load_checkouts(window, cx);
        self.form = self.current().and_then(|row| {
            row.version
                .map(|version| Box::new(Form::new(row, version, window, cx)))
        });
        if let Some(form) = &self.form {
            form.set_busy(
                !self.enabled
                    || self.current().is_some_and(|row| {
                        row.archived
                            || self
                                .listing
                                .as_ref()
                                .is_none_or(|listing| !listing.can_edit(row))
                    }),
                cx,
            );
        }
        self.error = None;
        cx.notify();
    }

    fn apply(
        &mut self,
        mut listing: Listing,
        id: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        listing
            .projects
            .sort_by_cached_key(|project| project.name.to_lowercase());
        let target = id
            .as_ref()
            .and_then(|id| listing.projects.iter().find(|row| row.id == *id));
        if let Some(target) = target {
            self.archived = target.archived;
        }
        let selection = target
            .or_else(|| {
                listing
                    .projects
                    .iter()
                    .find(|row| row.archived == self.archived)
            })
            .map(|row| row.id.clone());
        self.listing = Some(listing);
        self.select(selection, window, cx);
    }

    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let selected = self.selected.clone();
        let account = self.account;
        let task = cx.background_spawn(async move { Listing::read() });
        self.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, window, cx| {
                if signed_in_generation() != account {
                    return;
                }
                this.task = None;
                match result {
                    Ok(listing) => this.apply(listing, selected, window, cx),
                    Err(error) => {
                        this.error = Some(error.to_string());
                        cx.notify();
                    }
                }
            });
        }));
        cx.notify();
    }

    fn can_create(&self) -> bool {
        self.enabled
            && self.task.is_none()
            && self
                .listing
                .as_ref()
                .is_some_and(|listing| listing.me.kind == "human")
    }

    fn can_edit(&self) -> bool {
        self.enabled
            && self.task.is_none()
            && self.current().is_some_and(|row| {
                row.version.is_some()
                    && self
                        .listing
                        .as_ref()
                        .is_some_and(|listing| listing.can_edit(row))
            })
    }

    fn project_pending(&self, cx: &App) -> bool {
        self.task.is_some()
            || self
                .form
                .as_ref()
                .is_some_and(|form| form.workflow_pending(cx))
    }

    fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = &self.form else { return };
        let change = form.creation_key(cx).and_then(|key| {
            let fields = Box::new(form.write(cx)?);
            Ok(match key {
                Some(key) if self.can_create() => Some(Change::New(key, fields)),
                None if self.can_edit() && self.current().is_some_and(|row| !row.archived) => {
                    self.selected.clone().map(|id| Change::Edit(id, fields))
                }
                _ => None,
            })
        });
        match change {
            Ok(Some(change)) => self.send(change, window, cx),
            Ok(None) => {}
            Err(error) => {
                self.error = Some(error.to_owned());
                cx.notify();
            }
        }
    }

    fn send(&mut self, change: Change, window: &mut Window, cx: &mut Context<Self>) {
        let account = self.account;
        let task = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(PlanningWriteError::Read(Error::SignInNeeded));
            }
            let id = change.run(&client)?;
            let listing = Listing::read().map_err(|_| PlanningWriteError::Unconfirmed)?;
            Ok((id, listing))
        });
        if let Some(form) = &self.form {
            form.set_busy(true, cx);
        }
        self.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, window, cx| {
                if signed_in_generation() != account {
                    return;
                }
                this.task = None;
                this.archive_confirmation = false;
                if let Some(form) = &this.form {
                    form.set_busy(false, cx);
                }
                match result {
                    Ok((id, listing)) => this.apply(listing, Some(id), window, cx),
                    Err(error) => {
                        this.error = Some(error.to_string());
                        cx.notify();
                    }
                }
            });
        }));
        cx.notify();
    }

    fn set_archived(&mut self, archived: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.archived = archived;
        let id = self.listing.as_ref().and_then(|listing| {
            listing
                .projects
                .iter()
                .find(|row| row.archived == archived)
                .map(|row| row.id.clone())
        });
        self.select(id, window, cx);
    }

    fn confirm_archive(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(row) = self.current().filter(|_| self.can_edit())
            && let Some(form) = self.form.as_ref().filter(|form| !form.workflow_pending(cx))
        {
            let change = Change::Archive {
                id: row.id.clone(),
                version: form.version(cx),
                archived: !row.archived,
            };
            self.send(change, window, cx);
        }
    }
}

impl FormOwner for ProjectsSettings {
    fn project_form_mut(&mut self) -> Option<&mut Form> {
        self.form.as_deref_mut()
    }
}

impl BoardSettingsEditor for ProjectsSettings {
    fn snapshot(&self, _: &App) -> Value {
        Value::Null
    }

    fn values(&self, _: &App) -> Result<Map<String, Value>, String> {
        Ok(Map::new())
    }

    fn set_enabled(&mut self, enabled: bool, cx: &mut Context<Self>) {
        self.enabled = enabled;
        self.types.set_enabled(enabled, cx);
        if let Some(form) = &self.form {
            let allowed = self.selected.is_none() && self.can_create()
                || self.can_edit() && self.current().is_some_and(|row| !row.archived);
            form.set_busy(!allowed, cx);
        }
        cx.notify();
    }
}
