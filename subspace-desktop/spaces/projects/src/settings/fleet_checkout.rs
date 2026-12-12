mod view;

use subspace_framework::dashboard::avatar::FleetUniverse;

/// The checkout tab's words in `universe`: its tab, a repository's switch,
/// the note under the switches and the save button.
pub(super) struct CheckoutWords {
    pub(super) tab: String,
    pub(super) note: String,
    pub(super) save: String,
    fleet: &'static str,
}

impl CheckoutWords {
    pub(super) fn new(universe: FleetUniverse) -> Self {
        let fleet = universe.fleet();
        Self {
            tab: format!("{} checkout", fleet.one),
            note: format!(
                "Repositories go to the project's initiative {}. Turning off checkout leaves existing workspaces in place.",
                fleet.one_lower
            ),
            save: format!("Save {} checkout", fleet.one_lower),
            fleet: fleet.one_lower,
        }
    }

    /// The switch beside `repository`.
    pub(super) fn enable(&self, repository: &str) -> String {
        format!("Enable {} checkout for {repository}", self.fleet)
    }
}

use std::collections::BTreeMap;

use gpui_kit::{AppContext as _, Context, Task, Window};
use subspace_api_client::projects::{PlanningWriteError, ProjectRepositories};
use subspace_api_client::{Client, Error, signed_in_generation};

use super::ProjectsSettings;

#[derive(Default)]
pub(super) struct FleetCheckout {
    pub(super) tab: bool,
    supported: bool,
    project: Option<String>,
    task: Option<Task<()>>,
    refresh_failed: bool,
    result: Option<ProjectRepositories>,
    draft: Vec<bool>,
}

impl FleetCheckout {
    fn apply(&mut self, result: ProjectRepositories) {
        let edits: BTreeMap<_, _> = self
            .result
            .iter()
            .flat_map(|previous| &previous.items)
            .zip(&self.draft)
            .filter(|(row, checked)| row.fleet_checkout_enabled != **checked)
            .map(|(row, checked)| (row.repository.as_str(), *checked))
            .collect();
        self.draft = result
            .items
            .iter()
            .map(|row| {
                edits
                    .get(row.repository.as_str())
                    .copied()
                    .unwrap_or(row.fleet_checkout_enabled)
            })
            .collect();
        self.supported = true;
        self.refresh_failed = false;
        self.result = Some(result);
    }
}

impl ProjectsSettings {
    fn checkout_admin(&self) -> bool {
        self.listing
            .as_ref()
            .is_some_and(|listing| listing.me.is_admin && listing.me.kind == "human")
    }

    pub(super) fn checkouts_supported(&self) -> bool {
        self.fleet_checkout.supported
    }

    pub(super) fn load_checkouts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.fleet_checkout.task = None;
        if !self.checkout_admin() {
            self.fleet_checkout = FleetCheckout::default();
            return;
        }
        if self.fleet_checkout.project != self.selected {
            self.fleet_checkout.project = self.selected.clone();
            self.fleet_checkout.result = None;
        }
        let Some(id) = self.selected.clone() else {
            return;
        };
        let account = self.account;
        let task = cx.background_spawn(async move { Client::new()?.project_repositories(&id) });
        self.fleet_checkout.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, _, cx| {
                if signed_in_generation() != account {
                    return;
                }
                this.fleet_checkout.task = None;
                match result {
                    Ok(result) if result.supports_fleet_checkout => {
                        this.fleet_checkout.apply(result);
                    }
                    Ok(_) | Err(Error::NotFound) => this.fleet_checkout = FleetCheckout::default(),
                    Err(_) => this.fleet_checkout.refresh_failed = true,
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn save_checkouts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.project_pending(cx)
            || self.fleet_checkout.task.is_some()
            || self.fleet_checkout.refresh_failed
        {
            return;
        }
        let Some(id) = self.selected.clone() else {
            return;
        };
        let Some(result) = &self.fleet_checkout.result else {
            return;
        };
        let previous = result.version;
        if self
            .form
            .as_ref()
            .is_some_and(|form| form.version(cx) > previous)
        {
            self.error = Some(
                "Project settings changed. Review the refreshed repositories and save again."
                    .into(),
            );
            self.load_checkouts(window, cx);
            return;
        }
        let draft = self.fleet_checkout.draft.clone();
        let repositories: Vec<_> = result
            .items
            .iter()
            .zip(&draft)
            .filter(|(_, enabled)| **enabled)
            .map(|(row, _)| row.repository.clone())
            .collect();
        let account = self.account;
        let task = cx.background_spawn(async move {
            let client = Client::new()?;
            if signed_in_generation() != account {
                return Err(PlanningWriteError::Read(Error::SignInNeeded));
            }
            client.set_fleet_checkouts(&id, previous, &repositories)
        });
        self.error = None;
        if let Some(form) = &self.form {
            form.set_busy(true, cx);
        }
        self.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, window, cx| {
                if signed_in_generation() == account {
                    this.finish_checkout_save(previous, draft, result, window, cx);
                }
            });
        }));
        cx.notify();
    }

    fn finish_checkout_save(
        &mut self,
        previous: u32,
        draft: Vec<bool>,
        result: Result<u32, PlanningWriteError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.task = None;
        if let Some(form) = &self.form {
            form.set_busy(
                !self.can_edit() || self.current().is_some_and(|row| row.archived),
                cx,
            );
        }
        match result {
            Ok(version) => self.record_checkout_save(previous, version, draft, cx),
            Err(error) => {
                if matches!(
                    error,
                    PlanningWriteError::Conflict | PlanningWriteError::Unconfirmed
                ) {
                    self.load_checkouts(window, cx);
                }
                self.error = Some(error.to_string());
            }
        }
        cx.notify();
    }

    fn record_checkout_save(
        &mut self,
        previous: u32,
        version: u32,
        draft: Vec<bool>,
        cx: &mut Context<Self>,
    ) {
        if let Some(state) = &mut self.fleet_checkout.result {
            state.version = version;
            for (row, enabled) in state.items.iter_mut().zip(draft) {
                row.fleet_checkout_enabled = enabled;
            }
        }
        if let Some(form) = &mut self.form {
            form.accept_checkout_version(previous, version, cx);
        }
        if let Some(row) = self.listing.as_mut().and_then(|listing| {
            listing
                .projects
                .iter_mut()
                .find(|row| Some(&row.id) == self.selected.as_ref())
        }) && row.version == Some(previous)
        {
            row.version = Some(version);
        }
    }
}

#[cfg(test)]
mod tests;
