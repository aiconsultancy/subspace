//! TSX Spaces (experimental): native Spaces written in TSX with nsh,
//! shipped as signed `.nshpkg` packages and run in the content pane. The
//! workspace shell around them stays GPUI Kit. A package reads the system
//! only through the capabilities its user granted in Settings.

mod drafts;
mod fields;
mod grant;
mod guard;
mod host;
mod manage;
mod run;
mod saved;
mod store;
mod studio;
mod studio_view;
mod theme;
mod toolchain;
mod tools;
mod view;

#[cfg(test)]
mod fixtures;

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use gpui_kit::{
    App, AppContext as _, Context, EventEmitter, FocusHandle, Focusable, Render, SharedString,
    Window,
};
use subspace_framework::dashboard::settings::BoardSettings;
use subspace_framework::dashboard::workspace::{SpaceDock, SpaceDocks};
use subspace_framework::dashboard::{BoardArtwork, Dashboard, DashboardEvent, prefs, services};

pub use fields::settings_fields;

use crate::run::Running;
use crate::saved::Saved;
use crate::store::{Installed, Paths};
use subspace_tsx_system::Tier;

const NAVIGATOR_KEY: &str = "tsx.navigator";

struct RefreshResult {
    saved: Saved,
    packages: Vec<Installed>,
    drafts: Vec<drafts::Draft>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ManifestRefreshState {
    Pending(u64),
    Accepted,
}

struct ManifestRefresh {
    owner: studio::DraftOwner,
    revision: String,
    state: ManifestRefreshState,
}

#[derive(Default)]
struct DraftWatch {
    /// The exact install whose restart is waiting for the name lock.
    pending_restart: Option<studio::DraftOwner>,
    /// A manifest inventory read, or its accepted result awaiting a restart.
    manifest_refresh: Option<ManifestRefresh>,
    /// The last unavailable install/reason already reported.
    unavailable: Option<(String, String, String)>,
}

/// What the content pane shows for the selected package.
pub(crate) enum Content {
    Loading,
    Empty,
    Refused(String),
    NeedsGrant(Vec<subspace_tsx_system::Tier>),
    LaunchFailed(String),
    Failed(String),
    Running,
    /// A draft with no build yet.
    NotBuilt,
    /// A draft whose last build failed, with its output.
    BuildFailed(String),
}

/// The TSX Spaces Space.
pub struct TsxSpaces {
    focus: FocusHandle,
    config_file: Option<PathBuf>,
    saved: Saved,
    /// `None` while the packages are read and verified.
    packages: Option<Vec<Installed>>,
    /// The drafts, while developer mode is on.
    drafts: Vec<drafts::Draft>,
    selected: Option<PathBuf>,
    running: Option<Running>,
    /// Why the last install, removal or build record failed.
    notice: Option<String>,
    /// Why the selected package could not start.
    launch_error: Option<String>,
    /// The selected draft, while developer mode is on.
    selected_draft: Option<drafts::Name>,
    tab: studio::Tab,
    source: Option<studio::Source>,
    /// Dirty buffers retained separately from unavailable draft installs.
    recovery_source: Vec<studio::Source>,
    /// Confirmed deletions must not be restarted by the build watcher.
    deleting_drafts: Vec<studio::DraftOwner>,
    output: Option<studio::Output>,
    output_shown: bool,
    /// The build or test run under way.
    working: Option<toolchain::Log>,
    /// The output of the selected draft's last failed build.
    build_failure: Option<String>,
    /// When the running draft's bundle was built.
    draft_stamp: Option<String>,
    /// Deferred restarts, coalesced manifest reads and unavailable results.
    draft_watch: DraftWatch,
    /// The latest refresh: results of earlier ones are dropped.
    generation: u64,
    /// The latest refresh, for the background reads: only its inventory is
    /// written for Settings.
    latest: Arc<AtomicU64>,
    navigator: bool,
    visible: bool,
}

impl TsxSpaces {
    fn paths(&self) -> Option<Paths> {
        self.config_file.as_deref().map(Paths::beside)
    }

    fn selected_package(&self) -> Option<&Installed> {
        let selected = self.selected.as_ref()?;
        self.packages
            .as_ref()?
            .iter()
            .find(|package| &package.file == selected)
    }

    pub(crate) fn content(&self) -> Content {
        let Some(packages) = &self.packages else {
            return Content::Loading;
        };
        if let Some(draft) = self.selected_draft() {
            return self.draft_content(draft);
        }
        if packages.is_empty() {
            return Content::Empty;
        }
        match self.selected_package().map(|package| &package.state) {
            None => Content::Empty,
            Some(Err(reason)) => Content::Refused(reason.clone()),
            Some(Ok(verified)) => match (&self.running, &self.launch_error) {
                (Some(running), _) => match running.failure.borrow().clone() {
                    Some(failure) => Content::Failed(failure),
                    None => Content::Running,
                },
                (None, Some(reason)) => Content::LaunchFailed(reason.clone()),
                (None, None) => Content::NeedsGrant(verified.identity.declared.clone()),
            },
        }
    }

    fn draft_content(&self, draft: &drafts::Draft) -> Content {
        if let Some(output) = &self.build_failure {
            return Content::BuildFailed(output.clone());
        }
        match (&self.running, &self.launch_error) {
            (Some(running), _) => match running.failure.borrow().clone() {
                Some(failure) => Content::Failed(failure),
                None => Content::Running,
            },
            (None, Some(reason)) => Content::LaunchFailed(reason.clone()),
            (None, None) if waits_for_grant(&draft.identity, &self.saved) => {
                Content::NeedsGrant(draft.identity.declared.clone())
            }
            (None, None) => Content::NotBuilt,
        }
    }

    /// Reads Settings and the installed packages again, off the UI thread.
    fn refresh(&mut self, force: bool, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(config), Some(paths)) = (self.config_file.clone(), self.paths()) else {
            self.packages = Some(Vec::new());
            return;
        };
        self.generation += 1;
        let generation = self.generation;
        self.reconcile_draft_watch();
        if let Some(refresh) = &mut self.draft_watch.manifest_refresh {
            refresh.state = ManifestRefreshState::Pending(generation);
        }
        self.latest.store(generation, Ordering::SeqCst);
        let latest = self.latest.clone();
        let settings = cx.background_spawn(async move { saved::load(&config) });
        cx.spawn_in(window, async move |this, cx| {
            let saved = settings.await;
            let current = this.update_in(cx, |this, _, cx| {
                if this.generation != generation {
                    return false;
                }
                this.apply_draft_settings(saved.clone(), cx);
                true
            });
            let Ok(true) = current else {
                return;
            };
            let task = cx.background_executor().spawn(async move {
                let packages = store::installed(&paths, &saved.roots);
                let drafts = listed_drafts(&paths, &saved);
                store::locked(|| {
                    if latest.load(Ordering::SeqCst) == generation {
                        fields::write_inventory(&paths, &packages, &drafts);
                    }
                });
                RefreshResult {
                    saved,
                    packages,
                    drafts,
                }
            });
            let result = task.await;
            this.update_in(cx, |this, window, cx| {
                this.finish_refresh(generation, result, force, window, cx);
            })
            .ok();
        })
        .detach();
    }

    /// Settings revocation takes effect before package verification finishes.
    fn apply_draft_settings(&mut self, saved: Saved, cx: &mut Context<Self>) {
        let stop = self.running.as_ref().is_some_and(|running| {
            let identity = crate::grant::Identity {
                app_id: running.app_id.clone(),
                key_id: drafts::KEY_ID.into(),
                install: running.install.clone(),
                declared: running.declared.clone(),
            };
            running.app_id.starts_with(drafts::APP_ID_PREFIX)
                && (!saved.developer_mode || identity.granted(&saved) != running.granted)
        });
        self.saved = saved;
        if stop && let Some(running) = self.running.take() {
            running.stop(cx);
        }
        if !self.saved.developer_mode {
            self.draft_watch = DraftWatch::default();
            studio::reconcile_source(self);
        }
        cx.notify();
    }

    fn fresh_draft_settings(&mut self, cx: &mut Context<Self>) -> Saved {
        let Some(config) = self.config_file.as_deref() else {
            self.stop_runtime(cx);
            self.draft_watch = DraftWatch::default();
            return Saved::default();
        };
        let saved = saved::load(config);
        self.apply_draft_settings(saved.clone(), cx);
        saved
    }

    fn show(
        &mut self,
        saved: Saved,
        packages: Vec<Installed>,
        force: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.saved = saved;
        studio::reconcile_source(self);
        let keep = self
            .selected
            .clone()
            .filter(|file| packages.iter().any(|package| &package.file == file));
        self.selected = match self.selected_draft {
            Some(_) => None,
            None => keep.or_else(|| packages.first().map(|package| package.file.clone())),
        };
        self.packages = Some(packages);
        self.reconcile_draft_watch();
        studio::reconcile_package_source(self);
        if self.source.is_none() && self.tab == studio::Tab::Source {
            self.open_source(window, cx);
        }
        if !force && self.runs_selection() {
            self.show_running(cx);
        } else {
            self.restart(window, cx);
        }
    }

    /// Whether what runs is the selected package as verified now, with the
    /// grants Settings holds now.
    fn runs_selection(&self) -> bool {
        if let (Some(running), Some(draft)) = (&self.running, self.selected_draft()) {
            return running_draft_matches(
                (
                    &running.app_id,
                    &running.install,
                    &running.declared,
                    &running.granted,
                ),
                (
                    &draft.identity.app_id,
                    &draft.identity.install,
                    &draft.identity.declared,
                    &draft.identity.granted(&self.saved),
                ),
            );
        }
        let (Some(running), Some(Ok(verified))) = (
            &self.running,
            self.selected_package().map(|package| &package.state),
        ) else {
            return false;
        };
        running_matches(
            (&running.sha256, &running.granted),
            (&verified.sha256, &verified.identity.granted(&self.saved)),
        )
    }

    /// Settings and packages are as they were: the running package carries
    /// on, sending readings again if the Space is visible.
    fn show_running(&mut self, cx: &mut Context<Self>) {
        let visible = self.visible;
        if let Some(running) = &mut self.running {
            running.set_visible(visible, cx);
        }
        cx.notify();
    }

    /// Stops what runs and starts the selected package with its grants.
    fn restart(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reconcile_draft_watch();
        if let Some(draft) = self.selected_draft().cloned() {
            if self
                .deleting_drafts
                .iter()
                .any(|owner| owner.matches(&draft))
            {
                return;
            }
            if !self.fresh_draft_settings(cx).developer_mode {
                self.launch_error = None;
                return;
            }
            self.restart_draft(&draft, window, cx);
            return;
        }
        self.stop_runtime(cx);
        self.launch_error = None;
        let (Some(paths), Some(Ok(verified))) = (
            self.paths(),
            self.selected_package().map(|package| package.state.clone()),
        ) else {
            cx.notify();
            return;
        };
        if !waits_for_grant(&verified.identity, &self.saved) {
            let granted = verified.identity.granted(&self.saved);
            if self.launch(run::Launch::package(&verified), granted, &paths, window, cx) {
                self.accept(verified.clone(), paths.clone(), cx);
            }
        }
        cx.notify();
    }

    /// Starts the selected draft's last build, if it has one and is allowed
    /// what it asks for.
    fn restart_draft(
        &mut self,
        draft: &drafts::Draft,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.runs_selection() {
            self.stop_runtime(cx);
        }
        let built = match toolchain::built(draft) {
            Ok(built) => built,
            Err(reason) => {
                if reason.is_busy() {
                    self.draft_watch.pending_restart = Some(studio::DraftOwner::of(draft));
                } else {
                    self.finish_draft_restart();
                    self.stop_runtime(cx);
                    self.draft_stamp = reason.stamp();
                    self.build_failure = toolchain::failed_build(draft);
                    self.launch_error = None;
                    cx.notify();
                }
                return;
            }
        };
        self.finish_draft_restart();
        let stamp = built.watch_stamp(draft);
        let unchanged = stamp.is_some() && self.draft_stamp == stamp;
        self.draft_stamp = stamp;
        self.build_failure = None;
        self.launch_error = None;
        let launch = match run::Launch::draft(draft, built) {
            Ok(launch) => launch,
            Err(reason) => {
                self.stop_runtime(cx);
                self.launch_error = Some(reason);
                cx.notify();
                return;
            }
        };
        let saved = self.fresh_draft_settings(cx);
        let granted = launch.identity.granted(&saved);
        if unchanged && self.running_launch_matches(&launch, &granted) {
            return;
        }
        self.stop_runtime(cx);
        if !saved.developer_mode || waits_for_grant(&launch.identity, &saved) {
            return;
        }
        if let Some(paths) = self.paths() {
            self.launch(launch, granted, &paths, window, cx);
        }
        cx.notify();
    }

    fn stop_runtime(&mut self, cx: &mut Context<Self>) {
        if let Some(running) = self.running.take() {
            running.stop(cx);
        }
    }

    fn running_launch_matches(&self, launch: &run::Launch, granted: &[Tier]) -> bool {
        self.running.as_ref().is_some_and(|running| {
            running.app_id == launch.identity.app_id
                && running.install == launch.identity.install
                && running.sha256 == launch.sha256
                && running.declared == launch.identity.declared
                && running.granted == granted
                && running.failure.borrow().is_none()
        })
    }

    /// Starts `launch`; whether it started.
    fn launch(
        &mut self,
        launch: run::Launch,
        granted: Vec<subspace_tsx_system::Tier>,
        paths: &Paths,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        match run::start(launch, granted, paths, window, cx) {
            Ok(mut running) => {
                running.set_visible(self.visible, cx);
                self.running = Some(running);
                true
            }
            Err(reason) => {
                self.launch_error = Some(reason);
                false
            }
        }
    }

    /// Records the build once it runs, so older builds are refused, and says
    /// so if that fails.
    fn accept(&self, verified: store::Verified, paths: Paths, cx: &mut Context<Self>) {
        let roots = self.saved.roots.clone();
        let task = cx.background_spawn(async move { store::accept(&paths, &roots, &verified) });
        cx.spawn(async move |this, cx| {
            if let Err(reason) = task.await {
                this.update(cx, |this, cx| {
                    this.notice = Some(reason);
                    cx.notify();
                })
                .ok();
            }
        })
        .detach();
    }

    pub(crate) fn select(&mut self, file: PathBuf, window: &mut Window, cx: &mut Context<Self>) {
        if self.working == Some(toolchain::Log::Build) {
            return;
        }
        if self.selected.as_ref() != Some(&file) {
            if !self.save(window, cx) {
                return;
            }
            self.selected = Some(file);
            self.selected_draft = None;
            self.build_failure = None;
            self.source = None;
            self.restart(window, cx);
            if self.tab == studio::Tab::Source {
                self.open_source(window, cx);
            }
        }
    }

    fn toggle_navigator(&mut self, cx: &mut Context<Self>) {
        self.navigator = !self.navigator;
        prefs::set(
            cx,
            NAVIGATOR_KEY,
            if self.navigator { "shown" } else { "hidden" },
        );
        cx.notify();
    }
}

impl TsxSpaces {
    /// Nothing read yet: the config file and the saved navigator choice.
    fn empty(cx: &mut Context<Self>) -> Self {
        Self {
            focus: cx.focus_handle(),
            config_file: services(cx)
                .map(|services| services.config_file.clone())
                .or_else(subspace_framework::core::config::path),
            saved: Saved::default(),
            packages: None,
            drafts: Vec::new(),
            selected: None,
            selected_draft: None,
            tab: studio::Tab::Panel,
            source: None,
            recovery_source: Vec::new(),
            deleting_drafts: Vec::new(),
            output: None,
            output_shown: true,
            working: None,
            build_failure: None,
            draft_stamp: None,
            draft_watch: DraftWatch::default(),
            running: None,
            notice: None,
            launch_error: None,
            generation: 0,
            latest: Arc::default(),
            navigator: prefs::get(cx, NAVIGATOR_KEY).as_deref() != Some("hidden"),
            visible: false,
        }
    }
}

impl EventEmitter<DashboardEvent> for TsxSpaces {}

impl Focusable for TsxSpaces {
    fn focus_handle(&self, _cx: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for TsxSpaces {
    fn render(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl gpui_kit::IntoElement {
        view::render(self, window, cx)
    }
}

impl Dashboard for TsxSpaces {
    const ID: &'static str = "tsx";
    const TITLE: &'static str = "TSX Spaces";
    const DESCRIPTION: &'static str = "Native Spaces from signed TSX packages (experimental)";
    const ICON: Option<&'static str> = Some("icons/tsx.svg");
    const ARTWORK: BoardArtwork =
        BoardArtwork::new(&[("icons/tsx.svg", include_bytes!("../assets/tsx.svg"))]);
    const HELP_MARKDOWN: &'static str = include_str!("../help.md");

    fn agent_tools(
        environment: &subspace_framework::agent_tools::ToolEnvironment,
    ) -> Vec<std::sync::Arc<dyn subspace_framework::agent_tools::AgentTool>> {
        tools::agent_tools(environment)
    }

    fn settings() -> BoardSettings {
        BoardSettings {
            description: "Runs signed TSX packages built with [nsh](https://nsh.dev) as native Spaces. A package installs only if one of the roots below signed its key, and reads this computer only through the capabilities you allow. Developer mode also runs unsigned drafts you edit in the Space or with Copilot and MCP clients. Experimental.",
            ..Default::default()
        }
    }

    fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        host::share_facts(window, cx);
        run::follow_theme(cx);
        let mut this = Self::empty(cx);
        this.refresh(true, window, cx);
        Self::watch_builds(window, cx);
        this
    }

    fn activate(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.visible = true;
        // Settings may have changed the roots or the grants.
        self.refresh(false, window, cx);
    }

    fn covered(&mut self, covered: bool, window: &mut Window, cx: &mut Context<Self>) {
        // Settings opens over the Space; when it closes, apply what it saved,
        // such as new or revoked grants, without a Reload, shown or not.
        if reads_settings_again(covered) {
            self.refresh(false, window, cx);
        }
    }

    fn deactivate(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
        self.visible = false;
        if let Some(running) = &mut self.running {
            running.set_visible(false, cx);
        }
    }

    fn status(&self, _cx: &App) -> Option<SharedString> {
        view::status_line(self).map(SharedString::from)
    }

    fn docks(&self, _cx: &App) -> SpaceDocks {
        SpaceDocks {
            navigator: Some(self.navigator),
            // The Output panel, for a draft.
            inspector: self.selected_draft.is_some().then_some(self.output_shown),
        }
    }

    fn toggle_dock(&mut self, dock: SpaceDock, _window: &mut Window, cx: &mut Context<Self>) {
        match dock {
            SpaceDock::Navigator => self.toggle_navigator(cx),
            SpaceDock::Inspector => {
                self.output_shown = !self.output_shown;
                cx.notify();
            }
        }
    }

    fn busy(&self, _cx: &App) -> bool {
        self.packages.is_none()
    }

    fn reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.notice = None;
        self.refresh(true, window, cx);
    }
}

/// Whether a package or draft declares capabilities and none is allowed.
fn waits_for_grant(identity: &grant::Identity, saved: &Saved) -> bool {
    !identity.declared.is_empty() && identity.granted(saved).is_empty()
}

/// The drafts, when developer mode is on; none when it is off.
fn listed_drafts(paths: &Paths, saved: &Saved) -> Vec<drafts::Draft> {
    if saved.developer_mode {
        drafts::Drafts::of(paths).list()
    } else {
        Vec::new()
    }
}

/// Whether the Space reads Settings again: when what covered the window,
/// such as Settings, closes.
fn reads_settings_again(covered: bool) -> bool {
    !covered
}

/// Whether a running package, by its hash and grants, is the one to run.
fn running_matches(running: (&String, &Vec<Tier>), current: (&String, &Vec<Tier>)) -> bool {
    running == current
}

/// Whether a running draft still has the current install, declaration and grant.
fn running_draft_matches(
    running: (&String, &String, &Vec<Tier>, &Vec<Tier>),
    current: (&String, &String, &Vec<Tier>, &Vec<Tier>),
) -> bool {
    running == current
}

#[cfg(test)]
mod tests {
    use super::{listed_drafts, reads_settings_again, running_draft_matches, running_matches};
    use crate::drafts::{Drafts, Name, Origin, Template};
    use crate::saved::Saved;
    use crate::store::Paths;
    use subspace_tsx_system::Tier;

    #[test]
    fn closing_settings_applies_what_it_saved() {
        assert!(reads_settings_again(false));
        assert!(!reads_settings_again(true));
    }

    #[test]
    fn a_revoked_grant_or_a_changed_package_restarts_the_package() {
        let (hash, other) = ("a".to_owned(), "b".to_owned());
        let all = vec![Tier::Metrics, Tier::Apps];
        let fewer = vec![Tier::Metrics];
        assert!(running_matches((&hash, &all), (&hash, &all)));
        assert!(!running_matches((&hash, &all), (&hash, &fewer)));
        assert!(!running_matches((&hash, &all), (&other, &all)));
    }

    #[test]
    fn a_changed_draft_declaration_restarts_its_host_channel() {
        let app = "draft.panel".to_owned();
        let install = "install-a".to_owned();
        let declared = vec![Tier::Metrics, Tier::Facts];
        let granted = vec![Tier::Metrics];
        assert!(running_draft_matches(
            (&app, &install, &declared, &granted),
            (&app, &install, &declared, &granted),
        ));
        assert!(!running_draft_matches(
            (&app, &install, &declared, &granted),
            (&app, &install, &vec![Tier::Metrics], &vec![]),
        ));
    }

    #[test]
    fn with_developer_mode_off_no_draft_is_listed_or_runs() {
        let folder = tempfile::tempdir().unwrap();
        let paths = Paths::beside(&folder.path().join("config.json"));
        Drafts::of(&paths)
            .create(
                &Name::parse("panel").unwrap(),
                Origin::Template(Template::Minimal),
            )
            .unwrap();
        let off = Saved::default();
        assert!(listed_drafts(&paths, &off).is_empty());
        let on = Saved {
            developer_mode: true,
            ..Saved::default()
        };
        assert_eq!(listed_drafts(&paths, &on).len(), 1);
    }
}
