use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    App, AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render, Styled as _,
    Window, div,
};
use subspace_api_client::projects::{PlanningProject, ProjectFields};
use subspace_api_client::{Client, Error, signed_in_generation};
use subspace_framework::dashboard::{Tokens, anchored, feedback, fields};

use super::{Choices, select};

pub(super) struct Ownership {
    original_lead: Option<String>,
    original_initiative: String,
    lead: Option<Choices>,
    initiative: Option<Choices>,
    failed: bool,
    busy: bool,
}

impl Ownership {
    pub(super) fn load<T: 'static>(
        project: &PlanningProject,
        window: &mut Window,
        cx: &mut Context<T>,
    ) -> Entity<Self> {
        let original_lead = project.lead_id.clone();
        let original_initiative = project.initiative_id.clone().unwrap_or_default();
        let lead_fallback = project
            .lead_name
            .clone()
            .unwrap_or_else(|| "Current project lead".into());
        let initiative_fallback = project
            .initiative
            .as_ref()
            .map(|value| value.name.clone())
            .unwrap_or_else(|| "Current initiative".into());
        let account = signed_in_generation();
        cx.new(|cx: &mut Context<Self>| {
            let task = cx.background_spawn(async move { OwnershipChoices::read(account) });
            cx.spawn_in(window, async move |owner, cx| {
                let result = task.await;
                _ = owner.update_in(cx, |this, window, cx| {
                    if signed_in_generation() != account {
                        return;
                    }
                    match result {
                        Ok(OwnershipChoices {
                            current_user,
                            leads,
                            initiatives,
                        }) => {
                            let lead = this.original_lead.clone().unwrap_or(current_user);
                            this.lead = Some(picker(leads, &lead, &lead_fallback, window, cx));
                            let mut initiatives = initiatives;
                            initiatives.insert(0, (String::new(), "No initiative".to_owned()));
                            this.initiative = Some(picker(
                                initiatives,
                                &this.original_initiative,
                                &initiative_fallback,
                                window,
                                cx,
                            ));
                        }
                        Err(_) => this.failed = true,
                    }
                    cx.notify();
                });
            })
            .detach();
            Self {
                original_lead,
                original_initiative,
                lead: None,
                initiative: None,
                failed: false,
                busy: false,
            }
        })
    }

    pub(super) fn write(&self, fields: &mut ProjectFields, cx: &App) {
        fields.lead_id = self
            .lead
            .as_ref()
            .and_then(|lead| lead.read(cx).selected_value())
            .filter(|id| self.original_lead.as_ref() != Some(*id))
            .cloned();
        fields.initiative_id = self
            .initiative
            .as_ref()
            .and_then(|initiative| initiative.read(cx).selected_value())
            .filter(|id| **id != self.original_initiative)
            .map(|id| (!id.is_empty()).then(|| id.clone()));
    }

    pub(super) fn set_busy(&mut self, busy: bool, cx: &mut Context<Self>) {
        self.busy = busy;
        cx.notify();
    }
}

struct OwnershipChoices {
    current_user: String,
    leads: Vec<(String, String)>,
    initiatives: Vec<(String, String)>,
}

impl OwnershipChoices {
    fn read(account: Option<u64>) -> Result<Self, Error> {
        let client = Client::new()?;
        if signed_in_generation() != account {
            return Err(Error::SignInNeeded);
        }
        let me = client.me()?;
        let leads = client
            .project_lead_choices()?
            .into_iter()
            .filter(|lead| lead.kind == "human")
            .map(|lead| (lead.id, lead.display_name))
            .collect::<Vec<_>>();
        let initiatives = client
            .project_initiative_choices()?
            .into_iter()
            .filter(|value| {
                !value.archived && matches!(value.status.as_str(), "active" | "planned")
            })
            .map(|value| (value.id, value.name))
            .collect::<Vec<_>>();
        Ok(OwnershipChoices {
            current_user: me.user_id,
            leads,
            initiatives,
        })
    }
}

fn picker(
    mut choices: Vec<(String, String)>,
    selected: &str,
    fallback: &str,
    window: &mut Window,
    cx: &mut Context<Ownership>,
) -> Choices {
    if !choices.iter().any(|(id, _)| id == selected) {
        choices.push((selected.to_owned(), fallback.to_owned()));
    }
    let references: Vec<_> = choices
        .iter()
        .map(|(id, label)| (id.as_str(), label.as_str()))
        .collect();
    select(&references, selected, window, cx)
}

impl Render for Ownership {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        if self.failed {
            return v_flex().child(feedback::empty_line(
                &tokens,
                "project-owner-error",
                "Project leads and initiatives could not be loaded.",
            ));
        }
        let (Some(lead), Some(initiative)) = (&self.lead, &self.initiative) else {
            return v_flex().child(feedback::loading_line(
                &tokens,
                "project-owner-loading",
                "Loading leads and initiatives…",
            ));
        };
        v_flex().child(
            h_flex()
                .gap_3()
                .child(div().min_w_0().flex_1().child(fields::form_field(
                    "Project lead",
                    anchored::select(lead).disabled(self.busy),
                )))
                .child(div().min_w_0().flex_1().child(fields::form_field(
                    "Initiative",
                    anchored::select(initiative).disabled(self.busy),
                ))),
        )
    }
}
