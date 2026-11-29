//! Exchange the paired account for a scoped CLIProxyAPI web session.
use serde::Deserialize;
use std::time::Duration;
use subspace_framework::core::Secret;

use crate::{Backend, Client, Error, transport};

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

impl Client {
    pub fn management_session(&self, fleet: uuid::Uuid) -> Result<ManagementSession, Error> {
        self.current()?;
        if self.backend != Backend::Subspace {
            return Err(Error::NotFound);
        }
        let url = self.endpoint(&["fleets", &fleet.to_string(), "management-session"], &[])?;
        let response =
            transport::post_json(self, &url, &serde_json::json!({}), transport::READ_TIMEOUT)
                .map_err(|_| Error::Network)?;
        self.read(transport::check_response(response)?)
    }
}
