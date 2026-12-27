//! Account, initiative and selection changes for the Projects Space.
use crate::{ProjectSection, Projects, Record, initiative, milestone_page};
use gpui_kit::{Context, Window};
use subspace_api_client::{
    projects::PlanningProject, search_cache::Restored, signed_in_generation,
};

// qual:allow(coupling, oi) reason: "The Space controls its own account, selection and request lifetimes."
impl Projects {
    /// Closes the initiative chooser and both toolbars' overflow menus: the
    /// leading one through its anchors, the trailing one directly.
    pub(super) fn close_menus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.menu_anchors.dismiss(window, cx);
        self.initiative_menu = None;
        if let Some(trailing) = &self.trailing {
            trailing.update(cx, |trailing, cx| trailing.dismiss(window, cx));
        }
    }

    pub(super) fn follow_initiative(&mut self, cx: &mut Context<Self>) {
        let (id, hidden) = initiative::scope(self.initiatives.read(cx));
        if self.initiative_id != id || self.initiative_hidden != hidden {
            self.initiative_id = id;
            self.initiative_hidden = hidden;
            self.reconcile_selection(cx);
        }
        cx.notify();
    }

    pub(super) fn follow_account(&mut self, cx: &mut Context<Self>) {
        let account = signed_in_generation();
        let revision = subspace_api_client::search_cache::access_revision();
        if account == self.account && revision == self.access_revision {
            return;
        }
        self.account = account;
        self.access_revision = revision;
        self.directory_task = None;
        self.record_task = None;
        self.write_task = None;
        self.cache_task = None;
        self.pending_directory_cache = Default::default();
        self.pending_record_cache = Default::default();
        self.projects = None;
        self.retained_directory.clear();
        self.selected = None;
        self.search_destination = None;
        self.record = None;
        self.retained = None;
        self.milestones_stale = false;
        self.editor = None;
        self.membership_admin = None;
        self.member_editor = None;
        self.error = None;
        self.blocked_write = false;
        self.section = ProjectSection::Overview;
        self.milestone_pages = milestone_page::Pages::default();
        self.documents = Default::default();
        self.evidence.reset(cx);
        self.initiative_menu = None;
        if self.active {
            self.refresh(cx);
        }
        cx.notify();
    }

    /// Whether an editor is open or a write is under way, which holds the
    /// selection, refreshes and the initiative choice.
    pub(crate) fn editing_held(&self) -> bool {
        self.editor.is_some()
            || self.member_editor.is_some()
            || self.write_task.is_some()
            || self.documents.stays_open()
    }

    pub(super) fn reconcile_selection(&mut self, cx: &mut Context<Self>) {
        if self.editing_held() {
            return;
        }
        self.navigate_search_project(cx);
        let mut rows = self.visible_projects();
        let first = rows.next();
        let selected = self.selected.as_ref();
        if first
            .into_iter()
            .chain(rows)
            .any(|row| Some(&row.id) == selected)
        {
            return;
        }
        self.selected = first.map(|row| row.id.clone());
        self.documents = Default::default();
        self.evidence.reset(cx);
        self.record = None;
        self.retained = None;
        self.milestones_stale = false;
        self.error = None;
        self.blocked_write = false;
        self.section = ProjectSection::Overview;
        self.milestone_pages = milestone_page::Pages::default();
        self.read_record(cx);
    }

    pub(super) fn in_scope(&self, project: &PlanningProject) -> bool {
        project.directly_accessible()
            || (!self.initiative_hidden
                && self
                    .initiative_id
                    .as_ref()
                    .is_none_or(|id| project.initiative_id.as_ref() == Some(id)))
    }

    pub(super) fn visible_projects(&self) -> impl Iterator<Item = &PlanningProject> {
        self.directory_projects()
            .filter(|project| self.in_scope(project))
    }

    pub(super) fn directory_projects(&self) -> impl Iterator<Item = &PlanningProject> {
        self.projects
            .iter()
            .flatten()
            .flatten()
            .chain(self.retained_directory.iter().filter_map(Restored::current))
    }

    pub(super) fn visible_record(&self) -> Option<&Record> {
        if self.projects.as_ref().is_some_and(Result::is_err) {
            return None;
        }
        self.record
            .as_ref()
            .and_then(|record| record.as_ref().ok())
            .or_else(|| self.retained.as_ref().and_then(Restored::current))
            .filter(|record| {
                self.selected.as_ref() == Some(&record.project.id) && self.in_scope(&record.project)
            })
    }

    pub(super) fn select(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.selected.as_deref() == Some(id) || self.editing_held() {
            return;
        }
        self.search_destination = None;
        self.selected = Some(id.to_owned());
        self.documents = Default::default();
        self.evidence.reset(cx);
        self.record = None;
        self.retained = None;
        self.milestones_stale = false;
        self.error = None;
        self.blocked_write = false;
        self.section = ProjectSection::Overview;
        self.milestone_pages = milestone_page::Pages::default();
        self.read_record(cx);
        cx.notify();
    }
}
