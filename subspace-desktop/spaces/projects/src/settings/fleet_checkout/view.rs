use gpui_kit::component::{Disableable as _, v_flex};
use gpui_kit::{Context, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::projects::ProjectRepositories;
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    feedback, toggle,
};
use subspace_framework::lucide::IconName;

use super::ProjectsSettings;

impl ProjectsSettings {
    pub(in super::super) fn checkout_view(
        &self,
        tokens: &Tokens,
        cx: &Context<Self>,
    ) -> impl IntoElement {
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
