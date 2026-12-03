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
    result: Option<ProjectRepositories>,
    draft: Vec<bool>,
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
                        let edits: BTreeMap<_, _> = this
                            .fleet_checkout
                            .result
                            .iter()
                            .flat_map(|previous| &previous.items)
                            .zip(&this.fleet_checkout.draft)
                            .filter(|(row, checked)| row.fleet_checkout_enabled != **checked)
                            .map(|(row, checked)| (row.repository.as_str(), *checked))
                            .collect();
                        this.fleet_checkout.supported = true;
                        this.fleet_checkout.draft = result
                            .items
                            .iter()
                            .map(|row| {
                                edits
                                    .get(row.repository.as_str())
                                    .copied()
                                    .unwrap_or(row.fleet_checkout_enabled)
                            })
                            .collect();
                        this.fleet_checkout.result = Some(result);
                    }
                    Ok(_) | Err(Error::NotFound) => this.fleet_checkout = FleetCheckout::default(),
                    Err(_) => {}
                }
                cx.notify();
            });
        }));
    }

    fn save_checkouts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.project_pending(cx) {
            return;
        }
        let Some(id) = self.selected.clone() else {
            return;
        };
        let Some(result) = &self.fleet_checkout.result else {
            return;
        };
        let previous = result.version;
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
        self.task = Some(cx.spawn_in(window, async move |owner, cx| {
            let result = task.await;
            _ = owner.update_in(cx, |this, window, cx| {
                if signed_in_generation() != account {
                    return;
                }
                this.task = None;
                match result {
                    Ok(version) => {
                        if let Some(state) = &mut this.fleet_checkout.result {
                            state.version = version;
                            for (row, enabled) in state.items.iter_mut().zip(draft) {
                                row.fleet_checkout_enabled = enabled;
                            }
                        }
                        if let Some(form) = &mut this.form {
                            form.accept_checkout_version(previous, version, cx);
                        }
                        if let Some(row) = this.listing.as_mut().and_then(|listing| {
                            listing
                                .projects
                                .iter_mut()
                                .find(|row| Some(&row.id) == this.selected.as_ref())
                        }) && row.version == Some(previous)
                        {
                            row.version = Some(version);
                        }
                    }
                    Err(error) => {
                        if matches!(
                            error,
                            PlanningWriteError::Conflict | PlanningWriteError::Unconfirmed
                        ) {
                            this.load_checkouts(window, cx);
                        }
                        this.error = Some(error.to_string());
                    }
                }
                cx.notify();
            });
        }));
        cx.notify();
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
        let Some(result) = &self.fleet_checkout.result else {
            return if self.fleet_checkout.task.is_some() {
                settings.child(feedback::loading_line(
                    tokens,
                    "fleet-checkout-loading",
                    "Loading repositories…",
                ))
            } else {
                settings
                    .child(feedback::empty_line(
                        tokens,
                        "fleet-checkout-unavailable",
                        "Repository settings are unavailable.",
                    ))
                    .child(
                        action_button(
                            "reload-fleet-checkouts",
                            Intent::Quiet,
                            Some(IconName::RefreshCw),
                            "Retry",
                        )
                        .on_click(
                            cx.listener(|this, _, window, cx| this.load_checkouts(window, cx)),
                        ),
                    )
            };
        };
        if result.items.is_empty() {
            return settings.child(feedback::empty_line(
                tokens,
                "fleet-checkout-empty",
                "This project has no linked repositories.",
            ));
        }
        let disabled = !self.can_edit()
            || self.project_pending(cx)
            || self.fleet_checkout.task.is_some()
            || self.current().is_some_and(|row| row.archived);
        let draft = &self.fleet_checkout.draft;
        let dirty = result
            .items
            .iter()
            .zip(draft)
            .any(|(row, checked)| row.fleet_checkout_enabled != *checked);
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
            settings = settings.child(toggle::toggle_row(
                format!("Enable fleet checkout for {}", row.repository),
                switch,
            ));
        }
        settings
            .child(div().child("Repositories go to the project's initiative fleet. Turning off checkout leaves existing workspaces in place."))
            .child(action_button(
                "save-fleet-checkouts", Intent::Primary, Some(IconName::Check), "Save fleet checkout",
            )
            .disabled(disabled || !dirty)
            .on_click(cx.listener(|this, _, window, cx| this.save_checkouts(window, cx))))
    }
}
