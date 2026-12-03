use std::collections::BTreeMap;

use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{
    AppContext as _, Context, IntoElement, ParentElement as _, Styled as _, Task, Window, div,
};
use subspace_api_client::projects::{PlanningWriteError, ProjectRepositories};
use subspace_api_client::{Client, Error, signed_in_generation};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, toggle,
};
use subspace_framework::lucide::IconName;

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

    pub(super) fn checkout_view(&self, tokens: &Tokens, cx: &Context<Self>) -> impl IntoElement {
        let mut settings = v_flex().gap_3();
        let Some(project) = &self.selected else {
            return settings.child(feedback::empty_line(
                tokens,
                "fleet-checkout-no-project",
                "Select a project to see its linked repositories.",
            ));
        };
        let result = self.fleet_checkout.result.as_ref();
        let loading = self.fleet_checkout.task.is_some();
        if self.fleet_checkout.refresh_failed || (result.is_none() && !loading) {
            settings = settings.child(self.checkout_retry(tokens, result.is_some(), loading, cx));
        }
        let Some(result) = result else {
            return if loading {
                settings.child(feedback::loading_line(
                    tokens,
                    "fleet-checkout-loading",
                    "Loading repositories…",
                ))
            } else {
                settings
            };
        };
        if result.items.is_empty() {
            return settings.child(feedback::empty_line(
                tokens,
                "fleet-checkout-empty",
                "This project has no linked repositories.",
            ));
        }
        settings.child(self.checkout_switches(project, result, loading, cx))
    }

    fn checkout_retry(
        &self,
        tokens: &Tokens,
        cached: bool,
        loading: bool,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let message = if cached {
            "Could not refresh the repository list. Retry to save changes."
        } else {
            "Repository settings are unavailable."
        };
        v_flex()
            .gap_3()
            .child(feedback::empty_line(
                tokens,
                "fleet-checkout-unavailable",
                message,
            ))
            .child(
                action_button(
                    "reload-fleet-checkouts",
                    Intent::Quiet,
                    Some(IconName::RefreshCw),
                    "Retry",
                )
                .disabled(loading || self.project_pending(cx))
                .on_click(cx.listener(|this, _, window, cx| this.load_checkouts(window, cx))),
            )
    }

    fn checkout_switches(
        &self,
        project: &str,
        result: &ProjectRepositories,
        loading: bool,
        cx: &Context<Self>,
    ) -> impl IntoElement {
        let disabled = !self.can_edit()
            || self.project_pending(cx)
            || loading
            || self.fleet_checkout.refresh_failed
            || self.current().is_some_and(|row| row.archived);
        let draft = &self.fleet_checkout.draft;
        let dirty = result
            .items
            .iter()
            .zip(draft)
            .any(|(row, checked)| row.fleet_checkout_enabled != *checked);
        let mut switches = v_flex().gap_3();
        for (index, (row, checked)) in result.items.iter().zip(draft).enumerate() {
            let switch = toggle::switch(format!("fleet-checkout:{project}:{}", row.repository), cx)
                .checked(*checked)
                .disabled(disabled)
                .on_click(cx.listener(move |this, value: &bool, _, cx| {
                    if let Some(checked) = this.fleet_checkout.draft.get_mut(index) {
                        *checked = *value;
                        cx.notify();
                    }
                }));
            switches = switches.child(toggle::toggle_row(
                format!("Enable fleet checkout for {}", row.repository),
                switch,
            ));
        }
        switches
            .child(div().child("Repositories go to the project's initiative fleet. Turning off checkout leaves existing workspaces in place."))
            .child(action_button(
                "save-fleet-checkouts", Intent::Primary, Some(IconName::Check), "Save fleet checkout",
            )
            .disabled(disabled || !dirty)
            .on_click(cx.listener(|this, _, window, cx| this.save_checkouts(window, cx))))
    }
}

#[cfg(test)]
mod tests {
    use subspace_api_client::projects::ProjectRepository;

    use super::*;

    #[test]
    fn refresh_preserves_only_unsaved_edits_to_still_linked_repositories() {
        let repositories = |version, items: &[(&str, bool)]| ProjectRepositories {
            version,
            supports_fleet_checkout: true,
            items: items
                .iter()
                .map(|(repository, enabled)| ProjectRepository {
                    repository: (*repository).to_owned(),
                    fleet_checkout_enabled: *enabled,
                })
                .collect(),
        };
        let mut checkout = FleetCheckout::default();
        checkout.apply(repositories(
            1,
            &[
                ("example/first", false),
                ("example/removed", false),
                ("example/remote", false),
            ],
        ));
        checkout.draft[0] = true;
        checkout.draft[1] = true;
        checkout.refresh_failed = true;

        checkout.apply(repositories(
            2,
            &[
                ("example/remote", true),
                ("example/new", false),
                ("example/first", false),
            ],
        ));

        assert_eq!(checkout.draft, [true, false, true]);
        assert_eq!(checkout.result.as_ref().unwrap().version, 2);
        assert!(!checkout.refresh_failed);
    }
}
