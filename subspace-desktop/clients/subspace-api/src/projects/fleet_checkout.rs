use serde::Deserialize;
use serde_json::json;
use ureq::http::StatusCode;

use crate::{Client, Error, transport};

use super::{PlanningWriteError, write_result};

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

impl Client {
    pub fn project_repositories(&self, project: &str) -> Result<ProjectRepositories, Error> {
        self.current()?;
        self.get(&["projects", project, "repositories"], &[])
    }

    pub fn set_fleet_checkouts(
        &self,
        project: &str,
        version: u32,
        repositories: &[String],
    ) -> Result<u32, PlanningWriteError> {
        #[derive(Deserialize)]
        struct Saved {
            version: u32,
        }

        self.current()?;
        let url = self.endpoint(
            &["projects", project, "repositories", "fleet-checkout"],
            &[],
        )?;
        let response = transport::put_json(
            self,
            &url,
            &json!({ "version": version, "repositories": repositories }),
            transport::READ_TIMEOUT,
        )
        .map_err(|_| PlanningWriteError::Unconfirmed)?;
        self.current()?;
        write_result(&response, StatusCode::OK)?;
        self.read::<Saved>(response)
            .map(|saved| saved.version)
            .map_err(|_| PlanningWriteError::Unconfirmed)
    }
}
