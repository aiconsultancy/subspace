//! Exchange the paired account for a scoped CLIProxyAPI web session.
use serde::Deserialize;
use std::time::Duration;
use subspace_framework::core::Secret;

use crate::{Client, Error, transport};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagementSession {
    session: Secret,
    expires_in: u64,
}

impl ManagementSession {
    pub fn into_cookie(self) -> (Secret, Duration) {
        (self.session, Duration::from_secs(self.expires_in))
    }
}

// qual:allow(coupling, oi) reason: "This signed HTTP boundary composes the account lease, single management request and typed response."
impl Client {
    pub fn management_session(&self, fleet: uuid::Uuid) -> Result<ManagementSession, Error> {
        self.fleet_web_session(fleet, "management-session")
    }

    pub fn officer_code_session(&self, fleet: uuid::Uuid) -> Result<ManagementSession, Error> {
        self.fleet_web_session(fleet, "officer-code-session")
    }

    fn fleet_web_session(
        &self,
        fleet: uuid::Uuid,
        service: &str,
    ) -> Result<ManagementSession, Error> {
        self.pairing_available()?;
        let url = self.endpoint(&["fleets", &fleet.to_string(), service], &[])?;
        let response =
            transport::post_json(self, &url, &serde_json::json!({}), transport::READ_TIMEOUT)
                .map_err(|error| crate::route::blocking_failure(&error))?;
        self.read(transport::check_response(response)?)
    }
}
