//! Projects and their milestones, served by the active API account.

mod documents;
mod editor;
mod evidence;
mod initiative;
mod members;
mod milestone_page;
mod navigation;
mod project_editor;
mod repository_defaults;
mod requests;
mod search;
mod settings;
mod state;
#[cfg(test)]
mod test_workspace;
mod view;

use std::time::Duration;

use gpui_kit::{
    App, Context, Entity, EventEmitter, FocusHandle, Focusable, SharedString, Subscription, Task,
    Window,
};
use subspace_api_client::initiatives::Catalog;
use subspace_api_client::projects::{
    Milestone, MilestoneChange, MilestoneFields, PlanningProject, PlanningRecord as Record,
    ProjectCacheUpdate, ProjectFields,
};
use subspace_api_client::search_cache::Restored;
use subspace_api_client::{Error, signed_in_generation};
use subspace_framework::dashboard::{
    Dashboard, DashboardEvent, Modal, ReturnLocation,
    contracts::BoardContracts,
    full_text::{Hit, ReadPermit},
    menu::{Menu, MenuAnchors},
    overflow_toolbar::OverflowToolbar,
    prefs,
    settings::BoardSettings,
    workspace::{SpaceDock, SpaceDocks},
};
use subspace_framework::lucide::IconName;

const INSPECTOR_KEY: &str = "projects.inspector";
const ACCOUNT_WATCH: Duration = Duration::from_millis(250);

#[derive(Clone, Copy, Default, PartialEq, Eq)]
enum Tab {
    #[default]
    Overview,
    Milestones,
    Documents,
    Evidence,
}

enum Write {
    Project(ProjectFields),
    Add(MilestoneFields),
    Change(Milestone, MilestoneChange),
}

pub struct Projects {
    focus: FocusHandle,
    account: Option<u64>,
    access_revision: u64,
    active: bool,
    initiatives: Entity<Catalog>,
    initiative_id: Option<String>,
    initiative_hidden: bool,
    initiative_menu: Option<Entity<Menu>>,
    menu_anchors: MenuAnchors,
    /// The toolbar's leading controls, which overflow into a menu.
    leading: Option<Entity<OverflowToolbar>>,
    /// The toolbar's trailing actions, which overflow into a menu too.
    trailing: Option<Entity<OverflowToolbar>>,
    projects: Option<Result<Vec<PlanningProject>, Error>>,
    retained_directory: Vec<Restored<PlanningProject>>,
    selected: Option<String>,
    inspector_open: bool,
    record: Option<Result<Record, Error>>,
    retained: Option<Restored<Record>>,
    milestones_stale: bool,
    search_destination: Option<search::Destination>,
    tab: Tab,
    milestone_pages: milestone_page::Pages,
    documents: documents::Documents,
    evidence: evidence::Evidence,
    editor: Option<editor::Editor>,
    membership_admin: Option<subspace_api_client::model::Me>,
    member_editor: Option<members::Dialog>,
    error: Option<String>,
    blocked_write: bool,
    directory_task: Option<Task<()>>,
    record_task: Option<Task<()>>,
    write_task: Option<Task<()>>,
    cache_task: Option<Task<()>>,
    pending_directory_cache: ProjectCacheUpdate,
    pending_record_cache: ProjectCacheUpdate,
    _account_task: Task<()>,
    _initiative_changes: Subscription,
}

impl EventEmitter<DashboardEvent> for Projects {}

impl Focusable for Projects {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Dashboard for Projects {
    const ID: &'static str = "projects";
    const TITLE: &'static str = "Projects";
    const DESCRIPTION: &'static str = "Browse projects and manage milestones and documents";
    const ICON: Option<&'static str> = Some("icons/folder-open.svg");
    const HELP_MARKDOWN: &'static str = include_str!("../help.md");

    const SEARCHABLE: bool = true;

    fn agent_tools(
        environment: &subspace_framework::agent_tools::ToolEnvironment,
    ) -> Vec<std::sync::Arc<dyn subspace_framework::agent_tools::AgentTool>> {
        subspace_api_client::agent_tools::tools(
            environment,
            subspace_api_client::search_cache::Source::Projects,
        )
    }

    fn open_indexed_result_fenced(
        &mut self,
        hit: &Hit,
        permit: ReadPermit,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        use subspace_api_client::search_cache::{Source, may_open};
        if permit.valid() && may_open(hit, Source::Projects) {
            self.open_search_hit(hit, cx);
        }
    }

    fn settings() -> BoardSettings {
        BoardSettings {
            icon: Some(IconName::FolderOpen),
            description: Self::DESCRIPTION,
            notifications: false,
            background_updates: false,
            store_by_default: true,
            ..Default::default()
        }
    }

    fn settings_editor() -> Option<subspace_framework::dashboard::settings::SettingsEditorFactory> {
        Some(settings::factory)
    }

    fn new(_: &mut Window, cx: &mut Context<Self>) -> Self {
        let initiatives = Catalog::shared(cx);
        let (initiative_id, initiative_hidden) = initiative::scope(initiatives.read(cx));
        let changes = cx.observe(&initiatives, |this, _, cx| this.follow_initiative(cx));
        Self {
            focus: cx.focus_handle(),
            account: signed_in_generation(),
            access_revision: subspace_api_client::search_cache::access_revision(),
            active: false,
            initiatives,
            initiative_id,
            initiative_hidden,
            initiative_menu: None,
            menu_anchors: MenuAnchors::default(),
            leading: None,
            trailing: None,
            projects: None,
            retained_directory: Vec::new(),
            selected: None,
            inspector_open: prefs::get(cx, INSPECTOR_KEY).as_deref() != Some("hidden"),
            record: None,
            retained: None,
            milestones_stale: false,
            search_destination: None,
            tab: Tab::Overview,
            milestone_pages: milestone_page::Pages::default(),
            documents: documents::Documents::default(),
            evidence: evidence::Evidence::default(),
            editor: None,
            membership_admin: None,
            member_editor: None,
            error: None,
            blocked_write: false,
            directory_task: None,
            record_task: None,
            write_task: None,
            cache_task: None,
            pending_directory_cache: ProjectCacheUpdate::default(),
            pending_record_cache: ProjectCacheUpdate::default(),
            _account_task: cx.spawn(async |this, cx| {
                loop {
                    cx.background_executor().timer(ACCOUNT_WATCH).await;
                    if this.update(cx, |this, cx| this.follow_account(cx)).is_err() {
                        break;
                    }
                }
            }),
            _initiative_changes: changes,
        }
    }

    fn activate(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.active = true;
        self.follow_account(cx);
        if !self.busy(cx) {
            self.refresh(cx);
        }
    }

    fn deactivate(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.active = false;
        self.milestone_pages.preview = None;
        self.close_menus(window, cx);
        members::close(self, window, cx);
    }

    fn start_background(cx: &mut App) {
        subspace_api_client::search_cache::start(
            subspace_api_client::search_cache::Source::Projects,
            cx,
        );
        repository_defaults::start(cx);
    }

    fn stop_background(cx: &mut App) {
        subspace_api_client::search_cache::stop(
            subspace_api_client::search_cache::Source::Projects,
            cx,
        );
        repository_defaults::stop(cx);
    }

    fn contracts() -> BoardContracts {
        milestone_page::CONTRACTS
    }

    fn return_location(&self, _: &App) -> Option<ReturnLocation> {
        self.milestone_place()
            .or_else(|| self.evidence_place(None))
            .or_else(|| self.catalogue_place())
    }

    fn return_to(&mut self, key: &str, _: &mut Window, cx: &mut Context<Self>) -> bool {
        match key.split_once(':') {
            Some(("catalogue", _)) => self
                .catalogue_place()
                .is_some_and(|place| place.key.as_ref() == key),
            Some(("evidence", _)) => self.return_to_evidence(key, cx),
            _ => self.return_to_milestone(key, cx),
        }
    }

    fn busy(&self, _: &App) -> bool {
        self.directory_task.is_some()
            || self.record_task.is_some()
            || self.write_task.is_some()
            || self.documents.busy()
    }

    fn status(&self, _: &App) -> Option<SharedString> {
        let service = subspace_api_client::service_name();
        if let Some(summary) = self.evidence_summary()
            && let Some(record) = self.visible_record()
        {
            let count = evidence::view::issue_count(summary.issues_with_evidence);
            return Some(
                format!(
                    "{service} · {} · {count} with evidence",
                    record.project.name
                )
                .into(),
            );
        }
        let status = match &self.projects {
            Some(Err(Error::SignInNeeded)) => format!("{service} · Sign in required"),
            Some(Err(_)) => format!("{service} · Projects unavailable"),
            None if self.directory_task.is_some() && self.visible_projects().next().is_none() => {
                format!("{service} · Loading projects")
            }
            _ => match self.visible_projects().count() {
                1 => format!("{service} · 1 project"),
                count => format!("{service} · {count} projects"),
            },
        };
        Some(status.into())
    }

    fn docks(&self, _: &App) -> SpaceDocks {
        SpaceDocks {
            inspector: Some(self.inspector_open),
            ..SpaceDocks::NONE
        }
    }

    fn toggle_dock(&mut self, dock: SpaceDock, _: &mut Window, cx: &mut Context<Self>) {
        if dock == SpaceDock::Inspector {
            self.inspector_open = !self.inspector_open;
            let visibility = if self.inspector_open {
                "shown"
            } else {
                "hidden"
            };
            prefs::set(cx, INSPECTOR_KEY, visibility);
            cx.notify();
        }
    }

    fn reload(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        if self.tab == Tab::Documents && !self.documents.stays_open() {
            self.show_documents(cx);
        }
        if self.write_task.is_none() {
            self.reprobe_evidence(cx);
            self.refresh(cx);
            self.reload_milestone_issues(cx);
        }
    }

    fn modal(&self, _: &App) -> Option<Modal> {
        if self.editor.is_some() || self.member_editor.is_some() {
            Some(Modal::Dialog)
        } else {
            self.initiative_menu.as_ref().map(|_| Modal::Menu)
        }
    }

    fn commands(&self, cx: &Context<Self>) -> Vec<subspace_framework::dashboard::PaletteCommand> {
        members::commands(self, cx)
    }

    fn dismiss(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.close_menus(window, cx);
        self.dismiss_editor(window, cx);
        members::close(self, window, cx);
    }
}
