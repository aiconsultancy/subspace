//! Refreshes directory and overview data alongside the visible project.

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::{
    Client, Error, initiatives::Catalog, projects::PlanningProject, search_cache::Restored,
    signed_in_generation,
};

use crate::{Projects, Record};

pub(crate) fn transient_read(error: Error) -> bool {
    matches!(
        error,
        Error::Network | Error::InvalidResponse | Error::UnexpectedStatus(408 | 429 | 500..=599)
    )
}

// qual:allow(coupling, oi) reason: "Reads coordinate the live and retained records for the selected project."
impl Projects {
    pub(in crate::requests) fn apply_record(
        &mut self,
        mut result: Result<Record, Error>,
        cx: &mut Context<Self>,
    ) {
        self.record_task = None;
        let restart_directory = matches!(&result, Err(Error::Forbidden | Error::NotFound))
            && self.drop_inaccessible_project();
        let visible = self.visible_record();
        if result.as_ref().is_err_and(|error| transient_read(*error)) && visible.is_some() {
            cx.notify();
            return;
        }
        let mut stale = false;
        if let Ok(record) = &mut result {
            stale = retain_overview_parts(record, visible);
            self.apply_project_detail(&mut record.project);
        }
        self.milestones_stale = stale;
        self.retained = None;
        if self.record.as_ref() != Some(&result) {
            self.record = Some(result);
        }
        self.reconcile_selection(cx);
        if restart_directory {
            self.refresh_directory(cx);
        }
        cx.notify();
    }

    fn apply_project_detail(&mut self, project: &mut PlanningProject) {
        let directory = self.directory_projects().find(|row| row.id == project.id);
        if prefer_newer_project(project, directory) {
            self.pending_record_cache.skip_project();
        }
        if self.editor.is_none() {
            self.blocked_write = false;
            self.error = None;
        }
        self.sync_directory_row(project);
    }

    pub(crate) fn refresh(&mut self, cx: &mut Context<Self>) {
        if !self.editing_held() {
            self.refresh_directory(cx);
        }
    }

    fn refresh_directory(&mut self, cx: &mut Context<Self>) {
        if self.directory_task.is_some() {
            return;
        }
        self.initiatives.update(cx, Catalog::refresh);
        let account = self.account;
        let selection = self.selected.clone();
        let cached = (self.projects.is_none() && self.retained_directory.is_empty()).then(|| {
            cx.background_spawn(async {
                Client::new()
                    .map(|client| client.cached_projects())
                    .unwrap_or_default()
            })
        });
        let read = cx.background_spawn(async {
            Client::new().map_or_else(
                |error| (Err(error), Default::default()),
                |client| client.refresh_planning_projects(),
            )
        });
        self.directory_task = Some(cx.spawn(async move |this, cx| {
            if let Some(cached) = cached {
                let mut retained = cached.await;
                retained.retain(|row| row.current().is_some());
                retained.sort_by_cached_key(|row| row.current().map(project_order));
                if !retained.is_empty() {
                    _ = this.update(cx, |this, cx| {
                        if signed_in_generation() == account && this.projects.is_none() {
                            this.retained_directory = retained;
                            this.reconcile_selection(cx);
                            cx.notify();
                        }
                    });
                }
            }
            let (result, cache) = read.await;
            _ = this.update(cx, |this, cx| {
                if signed_in_generation() == account {
                    this.pending_directory_cache = cache;
                    this.apply_directory(result, selection.as_deref(), cx);
                    this.publish_project_cache(cx);
                }
            });
        }));
        cx.notify();
    }

    pub(in crate::requests) fn apply_directory(
        &mut self,
        result: Result<Vec<PlanningProject>, Error>,
        selection: Option<&str>,
        cx: &mut Context<Self>,
    ) {
        self.directory_task = None;
        let retained = self
            .retained_directory
            .iter()
            .any(|row| row.current().is_some());
        if result.as_ref().is_err_and(|error| transient_read(*error))
            && (self.projects.as_ref().is_some_and(Result::is_ok) || retained)
        {
            cx.notify();
            return;
        }
        let result = result.map(|rows| self.sorted_directory(rows));
        self.apply_live_directory(result);
        let before = self.selected.clone();
        self.reconcile_selection(cx);
        if self.selected == before
            && self.selected.as_deref() == selection
            && self.record_task.is_none()
            && !self.editing_held()
        {
            self.read_record(cx);
        }
        cx.notify();
    }

    fn apply_live_directory(&mut self, result: Result<Vec<PlanningProject>, Error>) {
        self.retained_directory.clear();
        if let Ok(rows) = &result {
            self.pending_directory_cache.reconcile_directory(rows);
        }
        if let (Ok(rows), Some(Ok(record))) = (&result, &mut self.record) {
            let directory = rows.iter().find(|row| row.id == record.project.id);
            if prefer_newer_project(&mut record.project, directory) {
                self.pending_record_cache.skip_project();
            }
        }
        if self.projects.as_ref() != Some(&result) {
            self.projects = Some(result);
        }
    }

    fn drop_inaccessible_project(&mut self) -> bool {
        let Some(id) = self.selected.as_ref() else {
            return false;
        };
        // A directory read started before the refusal could contain this row.
        let was_refreshing = self.directory_task.take().is_some();
        self.pending_directory_cache = Default::default();
        self.retained_directory
            .retain(|row| row.current().is_some_and(|row| &row.id != id));
        if let Some(Ok(rows)) = &mut self.projects {
            rows.retain(|row| &row.id != id);
        }
        was_refreshing
    }

    fn sorted_directory(&self, mut rows: Vec<PlanningProject>) -> Vec<PlanningProject> {
        if let Some(Ok(record)) = &self.record
            && let Some(row) = rows.iter_mut().find(|row| row.id == record.project.id)
            && row.version < record.project.version
        {
            row.clone_from(&record.project);
        }
        sort_projects(&mut rows);
        rows
    }

    fn sync_directory_row(&mut self, project: &PlanningProject) {
        if let Some(Ok(rows)) = &mut self.projects
            && let Some(row) = rows.iter_mut().find(|row| row.id == project.id)
            && *row != *project
            && row.version <= project.version
        {
            row.clone_from(project);
            sort_projects(rows);
        }
    }

    pub(crate) fn read_record(&mut self, cx: &mut Context<Self>) {
        self.record_task = None;
        let Some(id) = self.selected.clone() else {
            return;
        };
        self.read_recent_documents(cx);
        let account = self.account;
        let cached_id = id.clone();
        let cached = self
            .visible_record()
            .is_none()
            .then(|| cx.background_spawn(async move { cached_record(&cached_id) }));
        let live_id = id.clone();
        let read = cx.background_spawn(async move {
            Client::new().map_or_else(
                |error| (Err(error), Default::default()),
                |client| client.refresh_planning_record(&live_id),
            )
        });
        self.record_task = Some(cx.spawn(async move |this, cx| {
            if let Some(cached) = cached
                && let Some(cached) = cached.await
            {
                _ = this.update(cx, |this, cx| {
                    if signed_in_generation() == account
                        && this.selected.as_ref() == Some(&id)
                        && this.visible_record().is_none()
                        && cached.current().is_some()
                    {
                        this.retained = Some(cached);
                        cx.notify();
                    }
                });
            }
            let (result, cache) = read.await;
            _ = this.update(cx, |this, cx| {
                if signed_in_generation() == account && this.selected.as_ref() == Some(&id) {
                    this.pending_record_cache = cache;
                    this.apply_record(result, cx);
                    this.publish_project_cache(cx);
                }
            });
        }));
    }

    fn publish_project_cache(&mut self, cx: &mut Context<Self>) {
        // This cache has one revision for the Projects scope. Publishing either
        // response invalidates permits for both retained views.
        if self.directory_task.is_some()
            || self.record_task.is_some()
            || self.cache_task.is_some()
            || (self.pending_directory_cache.is_empty() && self.pending_record_cache.is_empty())
            || self
                .retained_directory
                .iter()
                .any(|row| row.current().is_some())
            || self.retained.as_ref().and_then(Restored::current).is_some()
        {
            return;
        }
        let directory = std::mem::take(&mut self.pending_directory_cache);
        let record = std::mem::take(&mut self.pending_record_cache);
        let account = self.account;
        let publish = cx.background_spawn(async move {
            directory.publish();
            record.publish();
        });
        self.cache_task = Some(cx.spawn(async move |this, cx| {
            publish.await;
            _ = this.update(cx, |this, cx| {
                if this.account == account {
                    this.cache_task = None;
                    this.publish_project_cache(cx);
                }
            });
        }));
    }
}

fn prefer_newer_project(project: &mut PlanningProject, row: Option<&PlanningProject>) -> bool {
    if let Some(row) = row.filter(|row| row.version > project.version) {
        project.clone_from(row);
        return true;
    }
    false
}

fn retain_overview_parts(record: &mut Record, previous: Option<&Record>) -> bool {
    let Some(previous) = previous else {
        return false;
    };
    if record
        .update
        .as_ref()
        .is_err_and(|error| transient_read(*error))
    {
        record.update.clone_from(&previous.update);
    }
    let stale = record
        .milestones
        .as_ref()
        .is_err_and(|error| transient_read(*error))
        && previous.milestones.is_ok();
    if stale {
        record.milestones.clone_from(&previous.milestones);
    }
    stale
}

fn cached_record(id: &str) -> Option<Restored<Record>> {
    let client = Client::new().ok()?;
    let project = client.cached_project(id)?;
    let milestones = client
        .cached_milestones(id)
        .iter()
        .filter_map(|row| row.current().cloned())
        .collect();
    Some(project.map(|project| Record {
        project,
        milestones: Ok(milestones),
        update: Ok(None),
    }))
}

fn project_order(project: &PlanningProject) -> (bool, String) {
    (project.archived, project.name.to_lowercase())
}

fn sort_projects(rows: &mut [PlanningProject]) {
    rows.sort_by_cached_key(project_order);
}
