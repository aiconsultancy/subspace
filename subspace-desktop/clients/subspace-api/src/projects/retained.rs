//! Pull-through storage for planning projects and milestones.
use std::{collections::HashSet, sync::Mutex};

use serde::de::DeserializeOwned;

use super::{Milestone, PlanningProject, PlanningRecord};
use crate::{
    Client, Error,
    search_cache::{self, Cache, Restored, Source},
};

/// A leased cache update to publish after the desktop adopts the live data.
#[derive(Default)]
pub struct ProjectCacheUpdate(Option<(Cache, Write)>);

enum Write {
    Directory(Vec<PlanningProject>),
    Overview {
        id: String,
        project: Option<Box<PlanningProject>>,
        milestones: Result<Vec<Milestone>, Error>,
    },
}

impl ProjectCacheUpdate {
    pub fn is_empty(&self) -> bool {
        self.0.is_none()
    }

    /// Publish the same project versions the desktop adopted.
    pub fn reconcile_directory(&mut self, reconciled: &[PlanningProject]) {
        if let Some((_, Write::Directory(rows))) = &mut self.0
            && rows.as_slice() != reconciled
        {
            rows.clear();
            rows.extend_from_slice(reconciled);
        }
    }

    /// Keep the milestone update when a newer directory row supplies project metadata.
    pub fn skip_project(&mut self) {
        if let Some((_, Write::Overview { project, .. })) = &mut self.0 {
            *project = None;
        }
    }

    pub fn publish(self) {
        let Some((cache, write)) = self.0 else {
            return;
        };
        match write {
            Write::Directory(rows) => store_projects(&cache, &rows),
            Write::Overview {
                id,
                project,
                milestones,
            } => {
                if let Some(project) = project {
                    store_project(&cache, &id, Ok(&project));
                }
                store_milestones(&cache, &id, &milestones);
            }
        }
    }
}

// qual:allow(coupling, oi) reason: "The planning reads publish typed API responses to the account's board store."
impl Client {
    pub fn planning_projects(&self) -> Result<Vec<PlanningProject>, Error> {
        let cache = Cache::for_client(self, Source::Projects);
        let rows = self.fetch_planning_projects()?;
        if let Some(cache) = cache {
            store_projects(&cache, &rows);
        }
        Ok(rows)
    }

    /// Fetches the directory without replacing its fenced cached view in flight.
    pub fn refresh_planning_projects(
        &self,
    ) -> (Result<Vec<PlanningProject>, Error>, ProjectCacheUpdate) {
        let cache = Cache::for_client(self, Source::Projects);
        let result = self.fetch_planning_projects();
        let write = cache
            .zip(result.as_ref().ok())
            .map(|(cache, rows)| (cache, Write::Directory(rows.clone())));
        (result, ProjectCacheUpdate(write))
    }

    fn fetch_planning_projects(&self) -> Result<Vec<PlanningProject>, Error> {
        self.planning_pages(&["projects"], &[("includeArchived".into(), "true".into())])
    }

    pub fn cached_projects(&self) -> Vec<Restored<PlanningProject>> {
        self.cached_planning_records("project", None)
    }

    pub fn planning_project(&self, id: &str) -> Result<PlanningProject, Error> {
        self.current()?;
        let cache = Cache::for_client(self, Source::Projects);
        let result = self.get(&["projects", id], &[]);
        if let Some(cache) = cache {
            store_project(&cache, id, result.as_ref());
        }
        result
    }

    pub fn cached_project(&self, id: &str) -> Option<Restored<PlanningProject>> {
        Cache::for_client(self, Source::Projects)?.read(id)
    }

    pub fn project_milestones(&self, id: &str) -> Result<Vec<Milestone>, Error> {
        let cache = Cache::for_client(self, Source::Projects);
        let result = self.planning_pages(&["projects", id, "milestones"], &[]);
        if let Some(cache) = cache {
            store_milestones(&cache, id, &result);
        }
        result
    }

    /// Fetches the overview before publishing any changes to its cached inputs.
    pub fn refresh_planning_record(
        &self,
        id: &str,
    ) -> (Result<PlanningRecord, Error>, ProjectCacheUpdate) {
        let cache = Cache::for_client(self, Source::Projects);
        let result = self.fetch_planning_record(id);
        if let (Err(error @ (Error::Forbidden | Error::NotFound)), Some(cache)) = (&result, &cache)
        {
            cache.remove_missing(id, error);
            remove_milestones(cache, id, |_| true);
            return (result, ProjectCacheUpdate::default());
        }
        let write = cache.zip(result.as_ref().ok()).map(|(cache, record)| {
            let write = Write::Overview {
                id: id.to_owned(),
                project: Some(Box::new(record.project.clone())),
                milestones: record.milestones.clone(),
            };
            (cache, write)
        });
        (result, ProjectCacheUpdate(write))
    }

    fn fetch_planning_record(&self, id: &str) -> Result<PlanningRecord, Error> {
        self.current()?;
        let project = self.get(&["projects", id], &[])?;
        let milestones = self.planning_pages(&["projects", id, "milestones"], &[]);
        let update = self.latest_project_update(id);
        Ok(PlanningRecord {
            project,
            milestones,
            update,
        })
    }

    pub fn cached_milestones(&self, project: &str) -> Vec<Restored<Milestone>> {
        self.cached_planning_records("milestone", Some(project))
    }

    fn cached_planning_records<T: DeserializeOwned>(
        &self,
        kind: &str,
        parent: Option<&str>,
    ) -> Vec<Restored<T>> {
        let Some(cache) = Cache::for_client(self, Source::Projects) else {
            return Vec::new();
        };
        cache
            .documents(kind, parent)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|row| cache.read(&row.id))
            .collect()
    }
}

fn store_projects<'a>(cache: &Cache, rows: impl IntoIterator<Item = &'a PlanningProject>) {
    // Both Settings and the Projects workspace publish metadata here. Keep
    // the version check and its write together across their background tasks.
    static PROJECT_ROWS: Mutex<()> = Mutex::new(());
    let Ok(_writer) = PROJECT_ROWS.lock() else {
        return;
    };
    cache.publish(
        rows.into_iter()
            .filter(|row| {
                let cached = cache.read::<PlanningProject>(&row.id);
                cached
                    .as_ref()
                    .and_then(Restored::current)
                    .is_none_or(|old| old.version <= row.version)
            })
            .map(|project| (search_cache::planning_project(project), Some(project))),
    );
}

fn store_project(cache: &Cache, id: &str, result: Result<&PlanningProject, &Error>) {
    match result {
        Ok(project) => store_projects(cache, [project]),
        Err(error) => cache.remove_missing(id, error),
    }
}

fn store_milestones(cache: &Cache, id: &str, result: &Result<Vec<Milestone>, Error>) {
    match result {
        Ok(rows) => {
            cache.publish(
                rows.iter()
                    .map(|row| (search_cache::milestone(id, row), Some(row))),
            );
            let ids: HashSet<&str> = rows.iter().map(|row| row.id.as_str()).collect();
            remove_milestones(cache, id, |row| !ids.contains(row));
        }
        Err(Error::NotFound | Error::Forbidden) => remove_milestones(cache, id, |_| true),
        Err(_) => {}
    }
}

fn remove_milestones(cache: &Cache, id: &str, remove: impl Fn(&str) -> bool) {
    if let Some(rows) = cache.documents("milestone", Some(id)) {
        cache.remove(
            &rows
                .into_iter()
                .filter(|row| remove(&row.id))
                .map(|row| row.id)
                .collect::<Vec<_>>(),
        );
    }
}
