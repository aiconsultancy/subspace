use super::*;

impl FleetApi {
    /// Install a managed session for a test's loopback Stargate fixture.
    // qual:api
    pub fn install_test_session(&mut self, fleet: &str, token: Secret, cx: &mut Context<Self>) {
        let address =
            address_of(self.record(fleet).expect("fixture fleet")).expect("fixture address");
        assert!(address.as_str().starts_with("http://127.0.0.1:"));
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
    }
}
