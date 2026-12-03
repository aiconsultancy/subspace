use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{
    AppContext as _, Context, IntoElement, ParentElement as _, Styled as _, Task, Window, div,
};
use subspace_api_client::projects::ProjectRepositories;
use subspace_api_client::{Client, signed_in_generation};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, toggle,
};
use subspace_framework::lucide::IconName;

use super::{ProjectsSettings, requests::Change};

#[derive(Default)]
pub(super) struct FleetCheckout {
    pub(super) tab: bool,
    supported: bool,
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
        self.fleet_checkout.result = None;
        if !self.checkout_admin() {
            return;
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
                this.fleet_checkout.result =
                    result.ok().filter(|result| result.supports_fleet_checkout);
                this.fleet_checkout.supported |= this.fleet_checkout.result.is_some();
                this.fleet_checkout.draft = this
                    .fleet_checkout
                    .result
                    .iter()
                    .flat_map(|result| &result.items)
                    .map(|row| row.fleet_checkout_enabled)
                    .collect();
                cx.notify();
            });
        }));
    }

    pub(super) fn checkout_view(&self, tokens: &Tokens, cx: &Context<Self>) -> impl IntoElement {
        let mut settings = v_flex().gap_3();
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
        let disabled = !self.can_edit() || self.current().is_some_and(|row| row.archived);
        let draft = &self.fleet_checkout.draft;
        let dirty = result
            .items
            .iter()
            .zip(draft)
            .any(|(row, checked)| row.fleet_checkout_enabled != *checked);
        for (index, row) in result.items.iter().enumerate() {
            let switch = toggle::switch(format!("fleet-checkout:{index}"), cx)
                .checked(draft[index])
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
            .on_click(cx.listener(|this, _, window, cx| {
                let Some(id) = this.selected.clone() else { return };
                let Some(result) = &this.fleet_checkout.result else { return };
                let repositories = result.items.iter().zip(&this.fleet_checkout.draft)
                    .filter(|(_, enabled)| **enabled)
                    .map(|(row, _)| row.repository.clone())
                    .collect();
                this.send(Change::FleetCheckout {
                    id, version: result.version, repositories,
                }, window, cx);
            })))
    }
}
