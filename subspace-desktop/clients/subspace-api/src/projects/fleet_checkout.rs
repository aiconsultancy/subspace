use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepositories {
    pub version: u32,
    #[serde(default)]
    pub supports_fleet_checkout: bool,
    pub items: Vec<ProjectRepository>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepository {
    pub repository: String,
    #[serde(default)]
    pub fleet_checkout_enabled: bool,
}

use crate::{Client, Error};
use std::collections::BTreeMap;
use subspace_framework::core::config::is_repo;

impl Client {
    pub fn project_repositories(&self, project: &str) -> Result<ProjectRepositories, Error> {
        self.current()?;
        self.get(&["projects", project, "repositories"], &[])
    }

    /// One set of linked repositories from the active projects visible to this account.
    pub fn project_repository_defaults(&self) -> Result<Vec<String>, Error> {
        let projects = self.all_projects()?;
        let mut repos = BTreeMap::new();
        for project in projects
            .iter()
            .filter(|project| project.archived_at.is_none())
        {
            let items = match self.project_repositories(&project.id) {
                Ok(page) => page.items,
                Err(Error::NotFound) => continue,
                Err(error) => return Err(error),
            };
            for item in items.into_iter().filter(|item| is_repo(&item.repository)) {
                repos
                    .entry(item.repository.to_ascii_lowercase())
                    .or_insert(item.repository);
            }
        }
        Ok(repos.into_values().collect())
    }
}

#[cfg(test)]
mod tests {
    use crate::Client;
    use subspace_framework::client_test_support::Mock;

    #[test]
    fn defaults_use_visible_active_projects_and_deduplicate_repositories() {
        let server = Mock::new(|request| {
            let path = request.path.split('?').next().unwrap();
            match path {
                "/api/v1/projects" => (200, serde_json::json!({"nextCursor":null,"items":[
                    {"id":"p1","key":"ONE","name":"One","defaultStateId":"s1"},
                    {"id":"p2","key":"TWO","name":"Two","defaultStateId":"s1"},
                    {"id":"p3","key":"OLD","name":"Old","defaultStateId":"s1","archivedAt":"2026-01-02T00:00:00Z"}
                ]}).to_string()),
                "/api/v1/projects/p1/repositories" => (200, serde_json::json!({"version":1,"items":[{"repository":"example/API"},{"repository":"https://example.test/invalid"}]}).to_string()),
                "/api/v1/projects/p2/repositories" => (200, serde_json::json!({"version":1,"items":[{"repository":"example/api"},{"repository":"example/web"}]}).to_string()),
                _ => panic!("unexpected fixture request {path}"),
            }
        });
        let client = Client::loopback(&format!("{}/api", server.base_url()), None).unwrap();
        assert_eq!(
            client.project_repository_defaults().unwrap(),
            ["example/API", "example/web"]
        );
    }
}
