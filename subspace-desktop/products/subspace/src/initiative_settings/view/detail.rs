use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{Context, Div, ParentElement as _, Styled as _, div, px};
use subspace_api_client::initiative_admin::Fleet;
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::fields::{self, InputRole};

use super::super::{Catalogue, Detail, Page, words};
use super::{MIN_TOOLBAR_INPUT_WIDTH, fleet_summary};
use subspace_framework::dashboard::avatar::FleetUniverse;

impl Page {
    pub(super) fn detail_page(
        &self,
        id: &str,
        detail: Option<&Detail>,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> Div {
        let toolbar = h_flex()
            .justify_between()
            .gap_2()
            .child(self.back(cx))
            .child(self.reload(Some(id), cx));
        let content = detail
            .zip(self.catalogue.as_ref())
            .map(|(detail, catalogue)| {
                let editable = catalogue.can_edit()
                    && !detail.initiative.archived
                    && !detail.initiative.ancestor_archived;
                v_flex()
                    .gap_5()
                    .child(fields::heading(detail.initiative.name.clone(), cx))
                    .children((!editable).then(|| {
                        fields::note(
                            tokens,
                            if catalogue.can_edit() {
                                "This initiative branch is archived."
                            } else {
                                "Only organisation administrators can edit these settings."
                            },
                        )
                    }))
                    .child(self.fleets(detail, catalogue, editable, tokens, cx))
                    .child(self.repositories(detail, editable, tokens, cx))
            });
        v_flex().gap_4().child(toolbar).children(content)
    }

    fn fleets(
        &self,
        detail: &Detail,
        catalogue: &Catalogue,
        editable: bool,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> Div {
        let disabled = self.busy.is_some() || self.reload_needed;
        let unavailable = detail
            .assigned
            .iter()
            .any(|id| !catalogue.fleets.iter().any(|fleet| &fleet.id == id));
        let universe = FleetUniverse::current(cx);
        let assignment = fleet_summary(&detail.initiative, catalogue, universe);
        let assignment = if detail.fleets_changed() {
            format!("Saved assignment: {assignment}")
        } else {
            assignment
        };
        v_flex()
            .gap_2()
            .child(fields::heading(words::assigned(universe), cx))
            .children(
                (!editable || detail.initiative.assigned_fleets().is_empty() || unavailable)
                    .then(|| fields::note(tokens, assignment)),
            )
            .children(editable.then(|| {
                v_flex()
                    .gap_2()
                    .children(
                        catalogue
                            .fleets
                            .iter()
                            .map(|fleet| fleet_control(fleet, detail, disabled, tokens, cx)),
                    )
                    .child(
                        h_flex().pt_1().child(
                            action_button(
                                "save-initiative-fleets",
                                Intent::Primary,
                                None,
                                words::save(universe),
                            )
                            .disabled(disabled || !detail.fleets_changed())
                            .on_click(cx.listener(|page, _, _, cx| page.save_fleets(cx))),
                        ),
                    )
            }))
    }

    fn repositories(
        &self,
        detail: &Detail,
        editable: bool,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> Div {
        let disabled = self.busy.is_some() || self.reload_needed;
        v_flex()
            .gap_2()
            .border_t_1()
            .border_color(tokens.line)
            .pt_4()
            .child(fields::heading("Repositories", cx))
            .children(
                detail
                    .repositories
                    .items
                    .is_empty()
                    .then(|| fields::note(tokens, "No repositories linked.")),
            )
            .children(
                detail
                    .repositories
                    .items
                    .iter()
                    .map(|item| repository_row(&item.repository, editable, disabled, cx)),
            )
            .children(editable.then(|| self.add_repository_control(disabled, cx)))
    }

    fn add_repository_control(&self, disabled: bool, cx: &mut Context<Self>) -> Div {
        h_flex()
            .gap_2()
            .flex_wrap()
            .child(
                div().flex_1().min_w(px(MIN_TOOLBAR_INPUT_WIDTH)).child(
                    fields::input(
                        &self.inputs.repository,
                        InputRole::Configuration,
                        "GitHub repository",
                    )
                    .disabled(disabled),
                ),
            )
            .child(
                action_button(
                    "add-initiative-repository",
                    Intent::Neutral,
                    None,
                    "Add repository",
                )
                .disabled(disabled || self.inputs.repository.read(cx).value().trim().is_empty())
                .on_click(cx.listener(|page, _, _, cx| page.add_repository(cx))),
            )
    }
}

fn repository_row(name: &str, editable: bool, disabled: bool, cx: &mut Context<Page>) -> Div {
    let name = name.to_owned();
    h_flex()
        .gap_3()
        .justify_between()
        .min_w_0()
        .py_1()
        .child(div().min_w_0().child(name.clone()))
        .children(editable.then(|| {
            action_button(
                format!("remove-initiative-repository-{name}"),
                Intent::Quiet,
                None,
                "Remove",
            )
            .accessibility_label(format!("Remove {name}"))
            .disabled(disabled)
            .on_click(
                cx.listener(move |page, _, _, cx| page.change_repository(name.clone(), true, cx)),
            )
        }))
}

fn fleet_control(
    fleet: &Fleet,
    detail: &Detail,
    disabled: bool,
    tokens: &Tokens,
    cx: &mut Context<Page>,
) -> Div {
    let checked = detail.assigned.contains(&fleet.id);
    let primary = detail.assigned.first() == Some(&fleet.id);
    let id = fleet.id.clone();
    h_flex()
        .gap_3()
        .flex_wrap()
        .child(
            Checkbox::new(format!("initiative-fleet-{}", fleet.id))
                .checked(checked)
                .disabled(disabled)
                .accessibility_label(fleet.name.clone())
                .label(fleet.name.clone())
                .on_click(cx.listener(move |page, checked: &bool, _, cx| {
                    page.toggle_fleet(&id, *checked, cx);
                })),
        )
        .children(primary.then(|| fields::note(tokens, "Primary")))
        .children((checked && !primary).then(|| {
            let id = fleet.id.clone();
            action_button(
                format!("primary-initiative-fleet-{id}"),
                Intent::Quiet,
                None,
                "Make primary",
            )
            .accessibility_label(format!("Make {} primary", fleet.name))
            .disabled(disabled)
            .on_click(cx.listener(move |page, _, _, cx| page.make_primary(&id, cx)))
        }))
}
