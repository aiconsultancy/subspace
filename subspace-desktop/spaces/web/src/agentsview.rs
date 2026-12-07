//! AgentsView opens the fleet's own web application in a scoped native view.

mod connection;
mod settings;
mod state;
mod view;

use std::time::Duration;

use gpui_kit::{
    App, Context, EventEmitter, FocusHandle, Focusable, SharedString, Subscription, Window,
};
use subspace_api_client::initiatives::Catalog;
use subspace_framework::dashboard::{
    Dashboard, DashboardEvent, Modal, PaletteCommand, Services, ThemeId,
    settings::{BoardSettings, SettingsEditorFactory},
};

use crate::page::PageEvent;
use crate::{
    fleet_picker::{OpenMenu, Picks},
    fleet_sites::Service,
};
pub(crate) use connection::Connection;
pub(crate) use state::ConnectionEvent;
use state::State;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

pub struct AgentsView {
    focus: FocusHandle,
    connection: Result<Option<Connection>, &'static str>,
    state: State,
    active: bool,
    covered: bool,
    native_menu: Option<OpenMenu>,
    _settings: Subscription,
    _initiative: Subscription,
    _fleet_choice: Subscription,
    _theme: Subscription,
    _poll: gpui_kit::Task<()>,
    mirror: crate::mirror::Mirror,
}

impl AgentsView {
    fn connection(catalogue: &Catalog, cx: &App) -> Result<Option<Connection>, &'static str> {
        let saved = cx
            .try_global::<Services>()
            .and_then(|services| services.config.board_settings.get(Self::ID));
        let empty = Default::default();
        let address = selected_address(catalogue, cx);
        Connection::for_selection(address.as_deref(), saved.unwrap_or(&empty))
    }

    fn apply_connection(
        &mut self,
        connection: Result<Option<Connection>, &'static str>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.update_connection(connection) && self.active && !self.covered {
            self.open(window, cx);
        }
        cx.notify();
    }

    fn update_connection(&mut self, connection: Result<Option<Connection>, &'static str>) -> bool {
        if self.connection == connection {
            return false;
        }
        self.connection = connection;
        self.state = State::Setup;
        self.mirror = crate::mirror::Mirror::new();
        true
    }

    fn poll(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(page) = self.state.page() else {
            return;
        };
        for event in page.take_events().0 {
            if let PageEvent::AgentsView(event) = event {
                if event == ConnectionEvent::Unavailable && self.retry(window, cx) {
                    // Any remaining events came from the discarded view.
                    return;
                }
                self.connection_event(event);
                self.sync_shown(cx);
                cx.notify();
            }
        }
        if matches!(&self.state, State::Opening { started, .. } if started.elapsed() >= CONNECT_TIMEOUT)
            && !self.retry(window, cx)
        {
            self.state = State::Failed(
                "The server did not answer. Check the address and your connection to the fleet.",
            );
            cx.notify();
        }
        if self.active
            && !self.covered
            && let State::Connected(page) = &self.state
        {
            self.mirror
                .snapshot(page, |board: &mut Self| &mut board.mirror, cx);
        }
    }

    fn connection_event(&mut self, event: ConnectionEvent) {
        match event {
            ConnectionEvent::Ready if matches!(self.state, State::Opening { .. }) => {
                if let State::Opening { page, .. } =
                    std::mem::replace(&mut self.state, State::Setup)
                {
                    self.state = State::Connected(page);
                }
            }
            ConnectionEvent::Rejected if self.state.page().is_some() => {
                self.state = match &self.connection {
                    Ok(Some(connection))
                        if subspace_client_fleet::uses_headscale_service_auth(
                            &connection.address,
                        ) =>
                    {
                        State::Failed(
                            "The fleet refused this connection. Check your device’s fleet access.",
                        )
                    }
                    _ => State::KeyRequired,
                };
            }
            ConnectionEvent::Unavailable if matches!(self.state, State::Opening { .. }) => {
                self.state = State::Failed(
                    "The server did not return AgentsView settings. Check the address and try again.",
                );
            }
            _ => {}
        }
    }

    fn sync_shown(&self, cx: &mut Context<Self>) {
        if let State::Connected(page) = &self.state {
            page.set_shown(
                self.active && !self.covered && self.native_menu.is_none(),
                cx,
            );
        }
    }

    fn set_native_menu(&mut self, menu: Option<OpenMenu>, cx: &mut Context<Self>) {
        self.native_menu = menu;
        self.sync_shown(cx);
    }
}

fn selected_address(catalogue: &Catalog, cx: &App) -> Option<String> {
    Picks::selected(Service::AgentsView, catalogue, cx)
        .map(|fleet| fleet.address)
        .or_else(|| Service::AgentsView.selected(catalogue).map(str::to_owned))
}

impl Focusable for AgentsView {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl EventEmitter<DashboardEvent> for AgentsView {}

impl Dashboard for AgentsView {
    const ID: &'static str = "agentsview";
    const TITLE: &'static str = "AgentsView";
    const DESCRIPTION: &'static str = "Browse your fleet’s agent sessions in AgentsView";
    const ICON: Option<&'static str> = Some("icons/bot.svg");
    const HELP_MARKDOWN: &'static str = include_str!("../agentsview-help.md");

    fn settings() -> BoardSettings {
        BoardSettings {
            description: Self::DESCRIPTION,
            ..Default::default()
        }
    }

    fn settings_editor() -> Option<SettingsEditorFactory> {
        Some(settings::editor)
    }

    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        Picks::install(cx);
        let catalogue = Catalog::shared(cx);
        catalogue.update(cx, |catalogue, cx| catalogue.refresh(cx));
        let observe_settings = catalogue.clone();
        let settings = cx.observe_global_in::<Services>(window, move |board, window, cx| {
            let catalogue = observe_settings.read(cx);
            let connection = Self::connection(catalogue, cx);
            board.apply_connection(connection, window, cx);
        });
        let initiative = cx.observe_in(&catalogue, window, |board, catalogue, window, cx| {
            let connection = Self::connection(catalogue.read(cx), cx);
            board.apply_connection(connection, window, cx);
        });
        let observe_fleet = catalogue.clone();
        let fleet_choice = cx.observe_global_in::<Picks>(window, move |board, window, cx| {
            let connection = Self::connection(observe_fleet.read(cx), cx);
            board.apply_connection(connection, window, cx);
        });
        let theme = cx.observe_global::<ThemeId>(|board, cx| {
            if let (Ok(Some(connection)), Some(page)) = (&board.connection, board.state.page()) {
                page.update_agentsview_appearance(connection, cx);
            }
        });
        let poll = cx.spawn_in(window, async |this, cx| {
            loop {
                cx.background_executor().timer(crate::POLL_INTERVAL).await;
                if this.update_in(cx, Self::poll).is_err() {
                    break;
                }
            }
        });
        Self {
            focus: cx.focus_handle(),
            connection: Self::connection(catalogue.read(cx), cx),
            state: State::Setup,
            active: false,
            covered: false,
            native_menu: None,
            _settings: settings,
            _initiative: initiative,
            _fleet_choice: fleet_choice,
            _theme: theme,
            _poll: poll,
            mirror: crate::mirror::Mirror::new(),
        }
    }

    fn activate(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.active = true;
        if matches!(self.state, State::Setup) {
            self.open(window, cx);
        }
        self.sync_shown(cx);
    }

    fn deactivate(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.active = false;
        if let Some(menu) = self.native_menu.take() {
            menu.dismiss(cx);
        }
        self.sync_shown(cx);
    }

    fn modal(&self, _: &App) -> Option<Modal> {
        self.native_menu.as_ref().map(|_| Modal::Menu)
    }

    fn commands(&self, cx: &Context<Self>) -> Vec<PaletteCommand> {
        crate::fleet_picker::commands(Service::AgentsView, cx)
    }

    fn dismiss(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if let Some(menu) = self.native_menu.take() {
            menu.dismiss(cx);
            self.sync_shown(cx);
        }
    }

    fn covered(&mut self, covered: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.covered = covered;
        if self.active
            && !covered
            && matches!(self.state, State::Setup)
            && self.connection != Ok(None)
        {
            self.open(window, cx);
        }
        self.sync_shown(cx);
    }

    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.open(window, cx);
    }

    fn status(&self, _: &App) -> Option<SharedString> {
        Some(
            match self.state {
                State::Setup => "AgentsView needs setup",
                State::Opening { .. } => "Connecting to AgentsView…",
                State::Connected(_) => "Connected to AgentsView",
                State::KeyRequired => "AgentsView API key required",
                State::Failed(_) => "AgentsView unavailable",
            }
            .into(),
        )
    }

    fn busy(&self, _: &App) -> bool {
        matches!(self.state, State::Opening { .. })
    }
}
