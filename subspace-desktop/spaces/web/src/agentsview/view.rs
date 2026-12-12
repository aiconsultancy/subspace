//! The AgentsView pane and its native toolbar.

use gpui_kit::{
    Context, InteractiveElement as _, IntoElement, ParentElement as _, Render, Styled as _, Window,
    div,
};
use subspace_framework::dashboard::{
    Dashboard, Tokens,
    action::{Intent, icon_button},
    feedback, links, workspace,
};
use subspace_framework::lucide::IconName;

use super::{AgentsView, State};
use crate::{fleet_picker, fleet_sites::Service, fleet_words};
use subspace_framework::dashboard::avatar::FleetUniverse;

impl Render for AgentsView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let (connect, key_note) = fleet_words::agentsview_setup(FleetUniverse::current(cx));
        let body = match &self.state {
            State::Setup => feedback::configuration(
                &tokens,
                Self::ID,
                connect,
                "Select an initiative with AgentsView or enter its address in Settings.",
            )
            .into_any_element(),
            State::KeyRequired => {
                feedback::configuration(&tokens, Self::ID, "Set an AgentsView API key", key_note)
                    .into_any_element()
            }
            State::Opening { .. } => feedback::skeleton(&tokens).into_any_element(),
            State::Connected(page) => self
                .mirror
                .image_over(page.view().into_element().into_any_element()),
            State::Failed(error) => feedback::error_box_with_settings(
                &tokens,
                Self::ID,
                "Cannot open AgentsView",
                error.clone(),
                cx.listener(|board, _, window, cx| board.open(window, cx)),
            )
            .into_any_element(),
        };
        div()
            .id(Self::ID)
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .child(self.pane(cx).child(body))
    }
}

impl AgentsView {
    fn pane(&self, cx: &mut Context<Self>) -> workspace::Pane {
        let pane = workspace::Pane::new("agentsview-pane");
        let picker = fleet_picker::button(Service::AgentsView, Self::set_native_menu, cx);
        let browser = match &self.connection {
            Ok(Some(connection)) => Some(browser_button(connection.address.to_string())),
            Ok(None) | Err(_) => None,
        };
        if picker.is_none() && browser.is_none() {
            return pane;
        }
        let toolbar = picker.into_iter().fold(
            workspace::Toolbar::new("agentsview-toolbar"),
            workspace::Toolbar::leading,
        );
        pane.toolbar(
            browser
                .into_iter()
                .fold(toolbar, workspace::Toolbar::trailing),
        )
    }
}

fn browser_button(address: String) -> impl IntoElement {
    icon_button(
        "agentsview-open-browser",
        Intent::Quiet,
        IconName::ExternalLink,
        "Open in browser",
    )
    .label("Open in browser")
    .on_click(move |_, _, cx| {
        links::open(&address, cx);
    })
}
