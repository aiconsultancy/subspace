//! Pull-through storage for planning projects and milestones.
use std::collections::HashSet;

use serde::de::DeserializeOwned;

use super::{Milestone, PlanningProject};
use crate::{
    Client, Error,
    search_cache::{self, Cache, Restored, Source},
};

// qual:allow(coupling, oi) reason: "The planning reads publish typed API responses to the account's board store."
impl Client {
    pub fn planning_projects(&self) -> Result<Vec<PlanningProject>, Error> {
        let cache = Cache::for_client(self, Source::Projects);
        let rows: Vec<PlanningProject> =
            self.planning_pages(&["projects"], &[("includeArchived".into(), "true".into())])?;
        if let Some(cache) = cache {
            cache.publish(
                rows.iter()
                    .map(|project| (search_cache::planning_project(project), Some(project))),
            );
        }
        Ok(rows)
    }

    pub fn cached_projects(&self) -> Vec<Restored<PlanningProject>> {
        self.cached_planning_records("project", None)
    }

    pub fn planning_project(&self, id: &str) -> Result<PlanningProject, Error> {
        self.current()?;
        let cache = Cache::for_client(self, Source::Projects);
        let result = self.get(&["projects", id], &[]);
        if let Some(cache) = cache {
            match &result {
                Ok(project) => {
                    cache.publish([(search_cache::planning_project(project), Some(project))])
                }
                Err(error) => cache.remove_missing(id, error),
            }
        }
        result
    }

    pub fn cached_project(&self, id: &str) -> Option<Restored<PlanningProject>> {
        Cache::for_client(self, Source::Projects)?.read(id)
    }

    pub fn project_milestones(&self, id: &str) -> Result<Vec<Milestone>, Error> {
        let cache = Cache::for_client(self, Source::Projects);
        let result: Result<Vec<Milestone>, Error> =
            self.planning_pages(&["projects", id, "milestones"], &[]);
        if let Some(cache) = cache {
            match &result {
                Ok(rows) => {
                    cache.publish(rows.iter().map(|milestone| {
                        (search_cache::milestone(id, milestone), Some(milestone))
                    }));
                    let ids: HashSet<&str> = rows.iter().map(|row| row.id.as_str()).collect();
                    if let Some(previous) = cache.documents("milestone", Some(id)) {
                        cache.remove(
                            &previous
                                .into_iter()
                                .filter(|record| !ids.contains(record.id.as_str()))
                                .map(|record| record.id)
                                .collect::<Vec<_>>(),
                        );
                    }
                }
                Err(Error::NotFound | Error::Forbidden) => {
                    if let Some(previous) = cache.documents("milestone", Some(id)) {
                        cache.remove(
                            &previous
                                .into_iter()
                                .map(|record| record.id)
                                .collect::<Vec<_>>(),
                        );
                    }
                }
                Err(_) => {}
            }
        }
        result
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
