use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{
    Context, Div, IntoElement, ParentElement as _, Render, Styled as _, Window, div, px,
};
use subspace_api_client::initiative_admin::Initiative;
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::fields::{self, InputRole};
use subspace_framework::lucide::IconName;

use super::{Catalogue, Page, Screen};

mod detail;

const MIN_TOOLBAR_INPUT_WIDTH: f32 = 144.;

impl Render for Page {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.started {
            self.started = true;
            cx.defer_in(window, |page, _, cx| page.load_catalogue(cx));
        }
        let tokens = Tokens::current(cx);
        let body = if self.connected(cx) {
            match &self.screen {
                Screen::List => self.list(&tokens, cx),
                Screen::Create => self.create_form(&tokens, cx),
                Screen::Detail { id, data } => self.detail_page(id, data.as_deref(), &tokens, cx),
            }
        } else {
            v_flex()
                .gap_3()
                .child(fields::note(
                    &tokens,
                    "Reload settings for the current account.",
                ))
                .child(self.reload(None, cx))
        };
        v_flex()
            .min_w_0()
            .gap_4()
            .children(self.connected(cx).then(|| self.feedback(&tokens)))
            .child(body)
    }
}

impl Page {
    fn feedback(&self, tokens: &Tokens) -> Div {
        v_flex()
            .gap_1()
            .children(
                self.error.as_deref().map(|message| {
                    fields::field_error(tokens, "initiative-settings-error", message)
                }),
            )
            .children(
                self.busy
                    .or(self.confirmation)
                    .map(|message| fields::note(tokens, message)),
            )
    }

    fn list(&self, tokens: &Tokens, cx: &mut Context<Self>) -> Div {
        let Some(catalogue) = &self.catalogue else {
            return v_flex().children(self.busy.is_none().then(|| self.reload(None, cx)));
        };
        let query = self.inputs.search.read(cx).value().trim().to_lowercase();
        let initiatives: Vec<_> = catalogue
            .initiatives
            .iter()
            .filter(|initiative| initiative.name.to_lowercase().contains(&query))
            .collect();
        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .gap_2()
                    .flex_wrap()
                    .child(
                        div().flex_1().min_w(px(MIN_TOOLBAR_INPUT_WIDTH)).child(
                            fields::input(
                                &self.inputs.search,
                                InputRole::Search,
                                "Search initiatives",
                            )
                            .cleanable(true),
                        ),
                    )
                    .child(self.reload(None, cx))
                    .children(catalogue.can_edit().then(|| {
                        action_button(
                            "new-initiative",
                            Intent::Primary,
                            Some(IconName::Plus),
                            "New initiative",
                        )
                        .on_click(cx.listener(|page, _, window, cx| page.start_create(window, cx)))
                    })),
            )
            .children(initiatives.is_empty().then(|| {
                fields::note(
                    tokens,
                    if query.is_empty() {
                        "No initiatives yet."
                    } else {
                        "No initiatives match your search."
                    },
                )
            }))
            .child(
                v_flex().children(
                    initiatives
                        .into_iter()
                        .map(|initiative| Self::initiative_row(initiative, catalogue, tokens, cx)),
                ),
            )
    }

    fn initiative_row(
        initiative: &Initiative,
        catalogue: &Catalogue,
        tokens: &Tokens,
        cx: &mut Context<Self>,
    ) -> Div {
        let id = initiative.id.clone();
        h_flex()
            .gap_3()
            .min_w_0()
            .py_3()
            .border_b_1()
            .border_color(tokens.line)
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_1()
                    .child(div().child(initiative.name.clone()))
                    .child(fields::note(
                        tokens,
                        fleet_summary(initiative, catalogue, FleetUniverse::current(cx)),
                    )),
            )
            .child(
                action_button(
                    format!("open-initiative-{id}"),
                    Intent::Neutral,
                    None,
                    "Open",
                )
                .accessibility_label(format!("Open {}", initiative.name))
                .on_click(cx.listener(move |page, _, window, cx| {
                    page.inputs
                        .repository
                        .update(cx, |input, cx| input.set_value("", window, cx));
                    page.open(id.clone(), cx);
                })),
            )
    }

    fn create_form(&self, tokens: &Tokens, cx: &mut Context<Self>) -> Div {
        let busy = self.busy.is_some();
        let owner = self
            .catalogue
            .as_ref()
            .map(|catalogue| catalogue.me.display_name.as_str());
        v_flex()
            .gap_4()
            .child(h_flex().child(self.back(cx)))
            .child(fields::heading("New initiative", cx))
            .child(fields::form_field(
                "Name",
                fields::input(
                    &self.inputs.name,
                    InputRole::Configuration,
                    "Initiative name",
                )
                .disabled(busy || self.reload_needed),
            ))
            .children(
                owner.map(|owner| fields::note(tokens, format!("You’ll be the owner ({owner})."))),
            )
            .child(
                h_flex().child(
                    action_button(
                        "create-initiative",
                        Intent::Primary,
                        None,
                        "Create initiative",
                    )
                    .disabled(
                        busy || self.reload_needed
                            || self.inputs.name.read(cx).value().trim().is_empty(),
                    )
                    .on_click(cx.listener(|page, _, _, cx| page.create_initiative(cx))),
                ),
            )
    }

    fn back(&self, cx: &mut Context<Self>) -> impl IntoElement {
        action_button(
            "back-to-initiatives",
            Intent::Quiet,
            Some(IconName::ArrowLeft),
            "All initiatives",
        )
        .disabled(self.busy.is_some())
        .on_click(cx.listener(|page, _, _, cx| {
            if page.catalogue_stale || page.reload_needed {
                page.load_catalogue(cx);
            } else {
                page.screen = Screen::List;
                page.reset_feedback();
                cx.notify();
            }
        }))
    }

    fn reload(&self, id: Option<&str>, cx: &mut Context<Self>) -> impl IntoElement {
        let id = id.map(str::to_owned);
        action_button(
            "reload-initiative-settings",
            Intent::Quiet,
            Some(IconName::RefreshCw),
            "Reload",
        )
        .disabled(self.busy.is_some())
        .on_click(cx.listener(move |page, _, _, cx| {
            if let Some(id) = &id {
                page.load_detail(id.clone(), true, cx);
            } else {
                page.load_catalogue(cx);
            }
        }))
    }
}

fn fleet_summary(
    initiative: &Initiative,
    catalogue: &Catalogue,
    universe: FleetUniverse,
) -> String {
    let effective = initiative.effective_fleets();
    if effective.is_empty() {
        super::words::none_assigned(universe)
    } else {
        let names = catalogue.fleet_names(effective, universe);
        if initiative.assigned_fleets().is_empty() {
            format!("{names} (inherited)")
        } else {
            names
        }
    }
}
