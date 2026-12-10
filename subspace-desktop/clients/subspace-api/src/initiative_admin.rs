//! The native API's initiative settings, guarded by its versioned writes.

use std::collections::HashSet;

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::json;

use crate::{Backend, Client, Error, model::Page, query::MAX_SCAN_PAGES, transport};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Initiative {
    pub id: String,
    pub name: String,
    pub version: u64,
    pub archived: bool,
    #[serde(default)]
    pub ancestor_archived: bool,
    fleet_id: Option<String>,
    fleet_ids: Option<Vec<String>>,
    effective_fleet_ids: Option<Vec<String>>,
}

impl Initiative {
    pub fn assigned_fleets(&self) -> &[String] {
        self.fleet_ids
            .as_deref()
            .unwrap_or(self.fleet_id.as_slice())
    }

    pub fn effective_fleets(&self) -> &[String] {
        self.effective_fleet_ids
            .as_deref()
            .unwrap_or_else(|| self.assigned_fleets())
    }
}

#[derive(Deserialize)]
pub struct Fleet {
    pub id: String,
    pub name: String,
}

#[derive(Deserialize)]
pub struct Repositories {
    pub version: u64,
    pub items: Vec<Repository>,
}

#[derive(Deserialize)]
pub struct Repository {
    pub repository: String,
}

#[derive(Debug, thiserror::Error)]
pub enum SettingsError {
    #[error(transparent)]
    Read(#[from] Error),
    #[error("Initiative settings changed elsewhere. Reload the initiative and try again.")]
    Conflict,
    #[error("Remove this repository from the initiative’s projects first.")]
    LinkedToProjects,
    #[error("Unarchive this initiative branch before editing.")]
    Archived,
    #[error("Only organisation administrators can change these settings.")]
    Forbidden,
    #[error("The server rejected these settings. Reload and check your selections.")]
    Invalid,
    #[error("The change could not be confirmed. Reload and check whether it was saved.")]
    Unconfirmed,
}

// qual:allow(coupling, oi) reason: "These initiative routes share version checks, account leases, and the bounded JSON transport."
impl Client {
    pub fn settings_initiatives(&self) -> Result<Vec<Initiative>, Error> {
        self.initiative_settings_pages("initiatives")
    }

    pub fn settings_fleets(&self) -> Result<Vec<Fleet>, Error> {
        self.initiative_settings_pages("fleets")
    }

    fn initiative_settings_pages<T: DeserializeOwned>(&self, route: &str) -> Result<Vec<T>, Error> {
        let mut items = Vec::new();
        let mut seen = HashSet::new();
        let mut query = vec![("limit".into(), "100".into())];
        loop {
            let page: Page<T> = self.initiative_settings_get(&[route], &query)?;
            items.extend(page.items);
            let Some(cursor) = page.next_cursor else {
                return Ok(items);
            };
            if seen.len() >= MAX_SCAN_PAGES || !seen.insert(cursor.clone()) {
                return Err(Error::InvalidResponse);
            }
            query.truncate(1);
            query.push(("cursor".into(), cursor));
        }
    }

    pub fn initiative_settings(
        &self,
        id: &str,
    ) -> Result<(Initiative, Repositories), SettingsError> {
        let initiative: Initiative = self.initiative_settings_get(&["initiatives", id], &[])?;
        let repositories = self.initiative_repository_catalogue(id)?;
        if initiative.version != repositories.version {
            return Err(SettingsError::Conflict);
        }
        Ok((initiative, repositories))
    }

    pub(crate) fn initiative_repository_catalogue(&self, id: &str) -> Result<Repositories, Error> {
        self.initiative_settings_get(&["initiatives", id, "repositories"], &[])
    }

    fn initiative_settings_get<T: DeserializeOwned>(
        &self,
        route: &[&str],
        query: &[(String, String)],
    ) -> Result<T, Error> {
        self.check_initiative_settings()?;
        let result = self.get(route, query)?;
        self.current()?;
        Ok(result)
    }

    pub fn create_initiative(
        &self,
        name: &str,
        owner_id: &str,
    ) -> Result<Initiative, SettingsError> {
        self.check_initiative_settings()?;
        let url = self.endpoint(&["initiatives"], &[])?;
        self.initiative_write_result(transport::post_json(
            self,
            &url,
            &json!({
                "name": name,
                "ownerId": owner_id,
                "channelConfiguration": { "memberUserIds": [owner_id] },
            }),
            transport::READ_TIMEOUT,
        ))
    }

    pub fn save_initiative_fleets(
        &self,
        id: &str,
        fleet_ids: &[String],
        version: u64,
    ) -> Result<Initiative, SettingsError> {
        self.check_initiative_settings()?;
        let url = self.endpoint(&["initiatives", id, "fleets"], &[])?;
        self.initiative_write_result(transport::put_json(
            self,
            &url,
            &json!({ "version": version, "fleetIds": fleet_ids }),
            transport::READ_TIMEOUT,
        ))
    }

    pub fn add_initiative_repository(
        &self,
        id: &str,
        repository: &str,
        version: u64,
    ) -> Result<Repositories, SettingsError> {
        self.check_initiative_settings()?;
        let url = self.endpoint(&["initiatives", id, "repositories"], &[])?;
        self.initiative_write_result(transport::put_json(
            self,
            &url,
            &json!({ "version": version, "repository": repository, "fleetCheckoutEnabled": false }),
            transport::READ_TIMEOUT,
        ))
    }

    pub fn remove_initiative_repository(
        &self,
        id: &str,
        repository: &str,
        version: u64,
    ) -> Result<Repositories, SettingsError> {
        self.check_initiative_settings()?;
        let url = self.endpoint(
            &["initiatives", id, "repositories"],
            &[
                ("version".into(), version.to_string()),
                ("repository".into(), repository.into()),
            ],
        )?;
        self.initiative_write_result(transport::delete(self, &url, transport::READ_TIMEOUT))
    }

    fn check_initiative_settings(&self) -> Result<(), Error> {
        if self.backend != Backend::Subspace {
            return Err(Error::NotFound);
        }
        self.current()
    }

    fn initiative_write_result<T: DeserializeOwned>(
        &self,
        result: Result<ureq::http::Response<ureq::Body>, ureq::Error>,
    ) -> Result<T, SettingsError> {
        self.current()?;
        let response = result.map_err(|_| SettingsError::Unconfirmed)?;
        if transport::is_access_challenge(&response) {
            return Err(Error::SignInNeeded.into());
        }
        match response.status().as_u16() {
            200 | 201 => self.read(response).map_err(|_| SettingsError::Unconfirmed),
            400 => Err(SettingsError::Invalid),
            401 => Err(Error::SignInNeeded.into()),
            403 => Err(SettingsError::Forbidden),
            404 => Err(Error::NotFound.into()),
            409 => Err(conflict(response)),
            _ => Err(SettingsError::Unconfirmed),
        }
    }
}

fn conflict(response: ureq::http::Response<ureq::Body>) -> SettingsError {
    #[derive(Deserialize)]
    struct Problem {
        detail: String,
    }
    let problem: Result<Problem, _> = transport::read_json(response);
    match problem.as_ref().map(|problem| problem.detail.as_str()) {
        Ok("Remove the repository from its projects first.") => SettingsError::LinkedToProjects,
        Ok("Unarchive the initiative branch before editing.") => SettingsError::Archived,
        _ => SettingsError::Conflict,
    }
}

#[cfg(test)]
mod tests;
