//! Web boards: each `webBoards` entry in the config file is a board that
//! shows one web page, or a web app from a folder of built files, in a
//! native web view. The app registers one instance per entry with
//! [`create`], and adds the entries of the web Spaces it ships with
//! [`builtin::install`]. On macOS a product may also compose a web Space
//! signed in with the app's own account, with `create_with_session`.

#[cfg(all(feature = "agentsview", any(target_os = "macos", windows)))]
pub mod agentsview;
mod app;
mod bridge;
#[cfg(target_os = "macos")]
mod browser_session;
pub mod builtin;
#[cfg(any(target_os = "macos", all(windows, feature = "agentsview")))]
mod fleet_picker;
pub mod fleet_sites;
mod fleet_words;
pub mod install;
pub mod manager;
mod manifest;
mod mirror;
#[cfg(target_os = "macos")]
mod officer_code;
#[cfg(target_os = "macos")]
mod officer_pairing;
mod page;
mod page_bridge;
mod pages;
mod policy;
mod source;
mod state;
#[cfg(test)]
mod tests;
mod toolbar;

use std::time::{Duration, Instant};

use gpui_kit::{
    AnyElement, App, AppContext as _, ClickEvent, Context, EventEmitter, FocusHandle, Focusable,
    InteractiveElement as _, IntoElement, ParentElement as _, Render, SharedString, Styled as _,
    Window, div,
};
#[cfg(target_os = "macos")]
use subspace_api_client::initiatives::Catalog;
use subspace_framework::core::config::web_boards::{WebBoard as WebBoardConfig, WebBoardSource};
use subspace_framework::dashboard::avatar::FleetUniverse;
use subspace_framework::dashboard::{
    Dashboard, DashboardEvent, DashboardHandle, KeyHelp, Tokens, contracts, feedback, workspace,
};

#[cfg(target_os = "macos")]
pub use browser_session::{
    InvalidScope, MAX_SESSION_LIFETIME, MIN_SESSION_LIFETIME, NativeSession, SessionAccount,
    SessionCookie, SessionFailure, SessionGrant, SessionScope, create_with_session,
};
use page::{Page, Profile, Start};
use pages::{PageSource, Placeholder};
pub use source::{configuration, description, fleet_console_settings_fields, settings_fields};
use state::PageState;
use toolbar::{Navigation, PageMove};

/// How often the board reads its page's events.
const POLL_INTERVAL: Duration = Duration::from_millis(100);
const INSTANCE: &str = "web-board";

/// The view of the configured web board `board`.
pub fn create(board: &WebBoardConfig, _window: &mut Window, cx: &mut App) -> DashboardHandle {
    let config = board.clone();
    DashboardHandle::from_entity(cx.new(|cx| WebBoard::with_config(config, cx)))
}

/// A fleet service owns a fresh view for each origin.
#[cfg(target_os = "macos")]
pub fn create_fleet_site(
    service: fleet_sites::Service,
    managed_session: officer_code::ManagedSession,
    window: &mut Window,
    cx: &mut App,
) -> DashboardHandle {
    if service == fleet_sites::Service::OfficerCode {
        return DashboardHandle::from_entity(cx.new(|cx| {
            let mut board = WebBoard::for_fleet_site(service, managed_session, cx);
            board.officers = officer_code::Officers::configured();
            let selected = board.officers.initial();
            board.select_fleet_site(service, selected, window, cx);
            board
        }));
    }
    let catalogue = Catalog::shared(cx);
    catalogue.update(cx, |catalogue, cx| catalogue.refresh(cx));
    if service == fleet_sites::Service::CliProxyApi {
        fleet_picker::Picks::install(cx);
    }
    DashboardHandle::from_entity(cx.new(|cx| {
        let mut board = WebBoard::for_fleet_site(service, managed_session, cx);
        let selected = fleet_site_selection(service, catalogue.read(cx), cx);
        board.select_fleet_site(service, selected, window, cx);
        cx.observe_in(&catalogue, window, move |board, catalogue, window, cx| {
            let selected = fleet_site_selection(service, catalogue.read(cx), cx);
            board.select_fleet_site(service, selected, window, cx);
        })
        .detach();
        if service == fleet_sites::Service::CliProxyApi {
            cx.observe_global_in::<fleet_picker::Picks>(window, move |board, window, cx| {
                let selected = fleet_site_selection(service, catalogue.read(cx), cx);
                board.select_fleet_site(service, selected, window, cx);
            })
            .detach();
        }
        board
    }))
}

#[cfg(target_os = "macos")]
fn fleet_site_selection(
    service: fleet_sites::Service,
    catalogue: &Catalog,
    cx: &App,
) -> Option<(String, String)> {
    if service == fleet_sites::Service::CliProxyApi
        && let Some(fleet) = fleet_picker::Picks::selected(service, catalogue, cx)
    {
        return Some((fleet.id, fleet.address));
    }
    Some((
        catalogue.selected()?.fleet_id.clone()?,
        service.selected(catalogue)?.to_owned(),
    ))
}

pub struct WebBoard {
    config: WebBoardConfig,
    start: Start,
    focus: FocusHandle,
    /// Created the first time the board is shown.
    page: Option<Page>,
    /// Why the page could not be created.
    error: Option<SharedString>,
    state: PageState,
    active: bool,
    covered: bool,
    last_external: Option<Instant>,
    bridge: Option<bridge::Bridge>,
    follow: page_bridge::Follow,
    mirror: mirror::Mirror,
    /// Where the page comes from: the config file, or a product's native
    /// session.
    source: PageSource,
    fleet_site: Option<fleet_sites::Service>,
    #[cfg(target_os = "macos")]
    selected_fleet: Option<String>,
    #[cfg(target_os = "macos")]
    last_session_attempt: u64,
    #[cfg(target_os = "macos")]
    officers: officer_code::Officers,
    #[cfg(target_os = "macos")]
    officer_pairing: officer_pairing::Pairing,
    #[cfg(target_os = "macos")]
    native_menu: Option<fleet_picker::OpenMenu>,
    #[cfg(target_os = "macos")]
    managed_session: officer_code::ManagedSession,
}

impl WebBoard {
    #[cfg(target_os = "macos")]
    fn for_fleet_site(
        service: fleet_sites::Service,
        managed_session: officer_code::ManagedSession,
        cx: &mut Context<Self>,
    ) -> Self {
        let config = WebBoardConfig {
            id: service.id().to_owned(),
            title: service.title().to_owned(),
            source: WebBoardSource::Url(String::new()),
            settings: Default::default(),
            secrets: Default::default(),
            permissions: Default::default(),
        };
        let mut board = Self::with_config(config, cx);
        board.fleet_site = Some(service);
        board.managed_session = managed_session;
        board
    }

    fn with_config(config: WebBoardConfig, cx: &mut Context<Self>) -> Self {
        Self::with_source(config, PageSource::Config, cx)
    }

    /// The board for `config`, whose page comes from `source`, which also
    /// says where the view starts and whether it has a bridge.
    fn with_source(config: WebBoardConfig, source: PageSource, cx: &mut Context<Self>) -> Self {
        Self::watch(cx);
        Self {
            start: source.start(&config),
            bridge: source.bridge(&config, cx),
            config,
            focus: cx.focus_handle(),
            page: None,
            error: None,
            state: PageState::default(),
            active: false,
            covered: false,
            last_external: None,
            follow: page_bridge::Follow::new(cx),
            mirror: mirror::Mirror::new(),
            source,
            fleet_site: None,
            #[cfg(target_os = "macos")]
            selected_fleet: None,
            #[cfg(target_os = "macos")]
            last_session_attempt: 0,
            #[cfg(target_os = "macos")]
            officers: officer_code::Officers::default(),
            #[cfg(target_os = "macos")]
            officer_pairing: officer_pairing::Pairing::default(),
            #[cfg(target_os = "macos")]
            native_menu: None,
            #[cfg(target_os = "macos")]
            managed_session: |_, _| None,
        }
    }

    #[cfg(target_os = "macos")]
    fn select_fleet_site(
        &mut self,
        service: fleet_sites::Service,
        selected: Option<(String, String)>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (fleet, address) = selected.as_ref().map_or((None, ""), |(fleet, address)| {
            (Some(fleet.as_str()), address.as_str())
        });
        officer_pairing::refresh(self, fleet, cx);
        if self.selected_fleet.as_deref() == fleet
            && matches!(&self.config.source, WebBoardSource::Url(previous) if previous == address)
        {
            if service == fleet_sites::Service::CliProxyApi {
                cx.notify();
            }
            return;
        }
        if let Some(session) = self.source.session() {
            self.last_session_attempt = session.last_attempt();
        }
        self.selected_fleet = fleet.map(str::to_owned);
        self.page = None;
        self.state = PageState::default();
        self.error = None;
        self.mirror = mirror::Mirror::new();
        self.config.source = WebBoardSource::Url(address.to_owned());
        let managed = fleet.filter(|fleet| service.managed(fleet) && !address.is_empty());
        self.source = match managed.and_then(|fleet| (self.managed_session)(fleet, address)) {
            Some(session) => {
                browser_session::register_revocation(cx);
                PageSource::Session(Box::new(browser_session::SessionPage::after(
                    session,
                    &self.config.title,
                    window.window_handle(),
                    self.last_session_attempt,
                )))
            }
            None => PageSource::Config,
        };
        self.start = self.source.start(&self.config);
        if managed.is_some() && self.source.session().is_none() {
            let universe = subspace_framework::dashboard::avatar::FleetUniverse::current(cx);
            self.error = Some(fleet_words::session_unavailable(universe).into());
        }
        if self.active {
            self.open_configured(window, cx);
            self.sync_shown(cx);
        }
        cx.notify();
    }

    /// Opens the page the config file names, unless it is open or failed.
    fn open_configured(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(target_os = "macos")]
        if self.source.session().is_some() {
            return;
        }
        if self.page.is_some()
            || self.error.is_some()
            || (self.fleet_site.is_some() && self.start.url.is_empty())
        {
            return;
        }
        let opened = self.open_page(window, cx);
        self.attach(opened);
        cx.notify();
    }

    fn attach(&mut self, opened: Result<Page, String>) {
        match opened {
            Ok(page) => self.page = Some(page),
            Err(error) => {
                subspace_framework::core::log::Logger::new(INSTANCE).record(
                    subspace_framework::core::log::Level::Error,
                    format!("{}: {error}", self.config.id),
                    &[],
                );
                self.error = Some(error.into());
            }
        }
    }

    fn open_page(&self, window: &mut Window, cx: &mut Context<Self>) -> Result<Page, String> {
        if let Some(problem) = source::problem(&self.config) {
            return Err(problem);
        }
        let profile = Profile::for_board(&self.config.id, cx);
        let fleet_console = self
            .bridge
            .as_ref()
            .is_some_and(|bridge| bridge.shares_fleets());
        Page::open(&self.start, &profile, fleet_console, window, cx)
    }

    fn watch(cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(POLL_INTERVAL).await;
                if this.update(cx, |board, cx| board.poll(cx)).is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    /// The board's one poll: the page's events, then a native session's
    /// account and clock.
    fn poll(&mut self, cx: &mut Context<Self>) {
        mirror::refresh(self, cx);
        self.read_events(cx);
        #[cfg(target_os = "macos")]
        {
            self.tick_session(cx);
            let fleet = self.selected_fleet.clone();
            officer_pairing::refresh(self, fleet.as_deref(), cx);
        }
    }

    fn read_events(&mut self, cx: &mut Context<Self>) {
        let Some(page) = &self.page else {
            return;
        };
        let (events, dropped) = page.take_events();
        if events.is_empty() && !dropped {
            return;
        }
        let current = dropped.then(|| page.url(cx)).flatten();
        if dropped {
            self.state.resync(current);
        }
        self.page_events(events, cx);
        cx.notify();
    }

    /// Applies a batch of the page's events in order, until one closes the
    /// page, such as a native session's signal that ends the session: the
    /// rest came from a page that is gone, and must not show its title or
    /// notices.
    fn page_events(&mut self, events: Vec<page::PageEvent>, cx: &mut Context<Self>) {
        for event in events {
            if self.page.is_none() {
                return;
            }
            self.page_event(event, cx);
        }
    }

    fn page_event(&mut self, event: page::PageEvent, cx: &mut Context<Self>) {
        #[cfg(target_os = "macos")]
        if event == page::PageEvent::SessionRequired {
            return self.signal_session(cx);
        }
        if let page::PageEvent::Message {
            source,
            body,
            epoch,
        } = event
        {
            let message = bridge::runtime::Incoming {
                source: &source,
                body: &body,
                epoch,
                shown: self.active && !self.covered,
            };
            return page_bridge::receive(self, message, cx);
        }
        if matches!(event, page::PageEvent::Loading(_))
            && let Some(bridge) = &mut self.bridge
        {
            bridge.badge = None;
            bridge.context = None;
        }
        if let Some(url) = self.state.apply(event) {
            self.open_externally(&url, cx)
        }
    }

    fn open_externally(&mut self, url: &str, cx: &mut Context<Self>) {
        let now = Instant::now();
        if policy::may_open_externally(self.last_external, now) {
            self.last_external = Some(now);
            subspace_framework::dashboard::links::open(url, cx);
        }
    }

    /// Show the native view only while the board is visible and nothing
    /// covers it.
    fn sync_shown(&self, cx: &mut Context<Self>) {
        if let Some(page) = &self.page {
            let shown = self.active && !self.covered;
            #[cfg(target_os = "macos")]
            let shown = shown && self.native_menu.is_none();
            page.set_shown(shown, cx);
        }
    }

    #[cfg(target_os = "macos")]
    fn set_native_menu(&mut self, menu: Option<fleet_picker::OpenMenu>, cx: &mut Context<Self>) {
        self.native_menu = menu;
        self.sync_shown(cx);
    }

    pub(crate) fn navigate(
        &mut self,
        navigation: Navigation,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match navigation {
            Navigation::Browser => self.open_in_browser(cx),
            Navigation::Reload => self.reload_or_retry(window, cx),
            Navigation::Back => self.move_page(PageMove::Back, cx),
            Navigation::Forward => self.move_page(PageMove::Forward, cx),
            Navigation::Home => self.move_page(PageMove::Home, cx),
        }
    }

    fn move_page(&mut self, to: PageMove, cx: &mut Context<Self>) {
        let Some(page) = &self.page else {
            return;
        };
        let result = toolbar::move_page(page, &self.start.url, to, cx);
        if let Err(error) = result {
            self.state.notice = Some(error);
            cx.notify();
        }
    }

    fn open_in_browser(&self, cx: &mut Context<Self>) {
        if let Some(url) = self.browser_target(cx) {
            subspace_framework::dashboard::links::open(&url, cx);
        }
    }

    /// What the pane shows under its toolbar: the page, or why there is
    /// none yet.
    fn body(&self, cx: &mut Context<Self>) -> AnyElement {
        let tokens = Tokens::current(cx);
        if let Some(service) = self.fleet_site.filter(|_| self.start.url.is_empty()) {
            let universe = FleetUniverse::current(cx);
            let hint = match service {
                fleet_sites::Service::OfficerCode => fleet_words::no_service(universe, true),
                fleet_sites::Service::AgentsView
                | fleet_sites::Service::CliProxyApi
                | fleet_sites::Service::Previews => fleet_words::no_service(universe, false),
            };
            return feedback::empty(
                &tokens,
                INSTANCE,
                format!("{} is unavailable", self.config.title),
                hint,
            )
            .into_any_element();
        }
        if let Some(page) = &self.page {
            return mirror::view(self, page.view().into_any_element(), cx);
        }
        match self.placeholder() {
            Placeholder::Failed(error) => feedback::error_box(
                &tokens,
                INSTANCE,
                "Cannot show this page",
                error,
                cx.listener(|board, _: &ClickEvent, window, cx| board.retry(window, cx)),
            )
            .into_any_element(),
            #[cfg(target_os = "macos")]
            Placeholder::SignIn(hint) => {
                feedback::empty(&tokens, INSTANCE, "Sign-in required", hint).into_any_element()
            }
            Placeholder::Opening => {
                feedback::loading_line(&tokens, "web-board-opening", "Opening the page…")
                    .px(workspace::text_edge(&tokens))
                    .py(tokens.pad_x)
                    .into_any_element()
            }
        }
    }
}

impl EventEmitter<DashboardEvent> for WebBoard {}

impl Focusable for WebBoard {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for WebBoard {
    /// The pane's toolbar, then the page. The native web view takes the
    /// bounds GPUI lays its element out at and draws above everything GPUI
    /// draws there, so the toolbar is a sibling above the pane's content,
    /// never inside the page's element.
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let page_toolbar = toolbar::render(self, cx);
        div()
            .id(SharedString::from(format!("{INSTANCE}-{}", self.config.id)))
            .track_focus(&self.focus)
            .size_full()
            .flex()
            .child(
                workspace::Pane::new("web-pane")
                    .toolbar(page_toolbar)
                    .child(self.body(cx)),
            )
    }
}

impl Dashboard for WebBoard {
    const ID: &'static str = "web";
    const TITLE: &'static str = "Web";
    const DESCRIPTION: &'static str = "A web page from the config file";
    const ICON: Option<&'static str> = Some("icons/globe.svg");
    const HELP_MARKDOWN: &'static str = include_str!("../help.md");

    fn contracts() -> contracts::BoardContracts {
        bridge::issues::CONTRACTS
    }

    fn settings() -> subspace_framework::dashboard::settings::BoardSettings {
        subspace_framework::dashboard::settings::BoardSettings {
            description: "Shows a website or a built local web app in a native web view. You can navigate the page and manage supported app settings and permissions. Web Spaces are available on macOS and Windows, not Linux.",
            notifications: true,
            ..Default::default()
        }
    }

    fn badge(&self, cx: &App) -> Option<SharedString> {
        bridge::runtime::badge(
            self.bridge.as_ref()?,
            self.page.as_ref()?,
            bridge::runtime::live_config(&self.config.id, cx)?,
            cx,
        )
    }

    fn agent_context(&self, cx: &App) -> Option<subspace_framework::dashboard::AgentContext> {
        bridge::runtime::context(
            self.bridge.as_ref()?,
            self.page.as_ref()?,
            bridge::runtime::live_config(&self.config.id, cx)?,
            cx,
        )
    }

    /// Only for the dashboard interface: the app creates web boards with
    /// [`create`], from the config file.
    fn new(_window: &mut Window, cx: &mut Context<Self>) -> Self {
        let config = WebBoardConfig {
            id: Self::ID.to_owned(),
            title: Self::TITLE.to_owned(),
            source: WebBoardSource::Url(String::new()),
            settings: Default::default(),
            secrets: Default::default(),
            permissions: Default::default(),
        };
        Self::with_config(config, cx)
    }

    fn activate(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.active = true;
        self.ensure_page(window, cx);
        page_bridge::attach_issues(self, cx);
        page_bridge::attach_fleets(self, cx);
        self.sync_shown(cx);
    }

    fn deactivate(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.active = false;
        #[cfg(target_os = "macos")]
        if let Some(menu) = self.native_menu.take() {
            menu.dismiss(cx);
        }
        self.sync_shown(cx);
    }

    fn covered(&mut self, covered: bool, _window: &mut Window, cx: &mut Context<Self>) {
        self.covered = covered;
        self.sync_shown(cx);
    }

    fn window_title(&self, _cx: &App) -> Option<SharedString> {
        self.state.title.clone().map(SharedString::from)
    }

    fn status(&self, _cx: &App) -> Option<SharedString> {
        self.state.status().map(SharedString::from)
    }

    fn busy(&self, _cx: &App) -> bool {
        self.state.loading
    }

    #[cfg(target_os = "macos")]
    fn commands(&self, cx: &Context<Self>) -> Vec<subspace_framework::dashboard::PaletteCommand> {
        if self.fleet_site == Some(fleet_sites::Service::CliProxyApi) {
            return fleet_picker::commands(fleet_sites::Service::CliProxyApi, cx);
        }
        officer_code::commands(self, cx)
    }

    #[cfg(target_os = "macos")]
    fn modal(&self, _cx: &App) -> Option<subspace_framework::dashboard::Modal> {
        self.native_menu
            .as_ref()
            .map(|_| subspace_framework::dashboard::Modal::Menu)
    }

    #[cfg(target_os = "macos")]
    fn dismiss(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        if let Some(menu) = self.native_menu.take() {
            menu.dismiss(cx);
            self.sync_shown(cx);
        }
    }

    fn keys(&self) -> &'static [KeyHelp] {
        &[]
    }

    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reload_or_retry(window, cx);
    }
}
