//! Account, initiative and selection changes for the Projects Space.
use crate::{
    ProjectSection, Projects, Record,
    documents::{OpenDocuments, comments},
    initiative, milestone_page,
};
use gpui_kit::{Context, Window};
use subspace_api_client::{
    projects::PlanningProject, search_cache::Restored, signed_in_generation,
};

/// What a project opens at again: the section it was left at, and the
/// documents open in tabs.
#[derive(Default)]
pub(crate) struct Resume {
    section: ProjectSection,
    pub(crate) documents: OpenDocuments,
}

// qual:allow(coupling, oi) reason: "The Space controls its own account, selection and request lifetimes."
impl Projects {
    /// Closes the Space's own menu and both toolbars' overflow menus: the
    /// leading one through its anchors, the trailing one directly.
    pub(super) fn close_menus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.menu_anchors.dismiss(window, cx);
        self.menu = None;
        if let Some(trailing) = &self.trailing {
            trailing.update(cx, |trailing, cx| trailing.dismiss(window, cx));
        }
    }

    /// Closes the popup of a menu that a change of account or access dropped.
    pub(super) fn close_expired_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if std::mem::take(&mut self.menu_expired) {
            self.close_menus(window, cx);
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
        self.keep_typed_text(cx);
        self.account = account;
        comments::forget_other_accounts(cx);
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
        self.resumes.clear();
        self.document_link = None;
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
        self.open_pages.clear();
        self.favourites = Default::default();
        self.evidence.reset(cx);
        self.menu_expired |= self.menu.take().is_some();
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
        let next = first.map(|row| row.id.clone());
        self.change_project(next, cx);
    }

    /// Opens `next` where it was left, or at its overview, and keeps where the
    /// project before it was left, while the person can still open that one.
    fn change_project(&mut self, next: Option<String>, cx: &mut Context<Self>) {
        let left = std::mem::replace(&mut self.selected, next);
        let left = left.filter(|left| self.directory_projects().any(|row| row.id == *left));
        if left.is_none() {
            self.keep_typed_text(cx);
        }
        let documents = std::mem::take(&mut self.documents).open;
        if let Some(left) = left {
            let resume = Resume {
                section: self.section,
                documents: documents.set_aside(),
            };
            self.resumes.insert(left, resume);
        }
        let resume = self
            .selected
            .as_ref()
            .and_then(|id| self.resumes.remove(id))
            .unwrap_or_default();
        self.section = resume.section;
        self.documents.open = resume.documents;
        self.folded = false;
        self.evidence.reset(cx);
        self.record = None;
        self.retained = None;
        self.milestones_stale = false;
        self.error = None;
        self.blocked_write = false;
        self.milestone_pages = milestone_page::Pages::default();
        self.read_record(cx);
        self.read_section(cx);
        cx.notify();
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
        self.document_link = None;
        self.search_destination = None;
        self.change_project(Some(id.to_owned()), cx);
    }
}
