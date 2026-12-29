use subspace_framework::core::Secret;

use crate::{Client, Error, transport};

mod link;
pub use link::{CrewPreference, OpenCodePairingOffer, OpenCodePairingShip};
use link::{Invite, validate_request};

const RESOURCE: &str = "opencode-pairings";

// qual:allow(coupling, oi) reason: "The pairing HTTP boundary combines the account lease, single-attempt issuance and a validated link."
impl Client {
    pub fn opencode_pairing_offer(&self, fleet: &str) -> Result<OpenCodePairingOffer, Error> {
        validate_request(self.backend, &self.base, fleet)?;
        let offer = self.get(&["fleets", fleet, RESOURCE], &[])?;
        self.current()?;
        Ok(offer)
    }

    pub fn set_preferred_crew(
        &self,
        fleet: &str,
        preferred: Option<&CrewPreference>,
    ) -> Result<OpenCodePairingOffer, Error> {
        validate_request(self.backend, &self.base, fleet)?;
        let url = self.endpoint(&["fleets", fleet, RESOURCE, "preference"], &[])?;
        self.current()?;
        let response = transport::put_json(
            self,
            &url,
            &serde_json::json!({"preferred": preferred}),
            transport::READ_TIMEOUT,
        )
        .map_err(|error| crate::route::blocking_failure(&error))?;
        let offer = self.read(transport::check_response(response)?)?;
        self.current()?;
        Ok(offer)
    }

    pub fn opencode_pairing_link(&self, fleet: &str) -> Result<Secret, Error> {
        validate_request(self.backend, &self.base, fleet)?;
        self.current()?;
        let url = self.endpoint(&["fleets", fleet, RESOURCE], &[])?;
        let response =
            transport::post_json(self, &url, &serde_json::json!({}), transport::READ_TIMEOUT)
                .map_err(|error| crate::route::blocking_failure(&error))?;
        let invite: Invite = self.read(transport::check_response(response)?)?;
        self.current()?;
        invite.into_link(self.endpoint(&["fleets", fleet, RESOURCE, "redeem"], &[])?)
    }
}
