use std::time::SystemTime;

use gpui_kit::{Context, Task};
use subspace_api_client::signed_in_generation;
use subspace_framework::core::Secret;

use super::{Access, FleetApi, MAX_LIFETIME, Read, Session, SessionRenewal};
use crate::directory::{FleetState, address_of};

impl FleetApi {
    /// Install a managed session for a test's loopback Stargate fixture.
    // qual:api
    pub fn install_test_session(
        &mut self,
        fleet: &str,
        token: Secret,
        cx: &mut Context<Self>,
    ) -> Result<(), FleetState> {
        let record = self.record(fleet).ok_or(FleetState::NotConfigured)?;
        let address = address_of(record)?;
        if !address.as_str().starts_with("http://127.0.0.1:") {
            return Err(FleetState::InvalidAddress);
        }
        self.reads
            .sessions
            .entry(fleet.to_owned())
            .or_insert_with(|| Read {
                access: Access::Checking,
                origin: None,
                renewal: SessionRenewal::default(),
                _task: Task::ready(()),
            });
        let session = Session {
            address: address.clone(),
            token,
            account: signed_in_generation(),
            expires: SystemTime::now() + MAX_LIFETIME,
        };
        self.apply_session(fleet, Access::Managed(Some(session)), Some(address), cx);
        Ok(())
    }
}
