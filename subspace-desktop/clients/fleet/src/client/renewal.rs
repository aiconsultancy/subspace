//! A diff read refused while its bearer was renewed can use the new lease once.

use std::sync::{Arc, Mutex};

use serde::de::DeserializeOwned;

use super::{Error, FleetClient};

#[derive(Clone, Default)]
pub(crate) struct SessionRenewal(Arc<Mutex<Option<(u64, FleetClient)>>>);

impl SessionRenewal {
    pub(crate) fn publish(&self, generation: u64, client: FleetClient) {
        if let Ok(mut lease) = self.0.lock() {
            *lease = Some((generation, client));
        }
    }

    pub(crate) fn clear(&self) {
        if let Ok(mut lease) = self.0.lock() {
            lease.take();
        }
    }

    pub(crate) fn client(&self, mut client: FleetClient) -> FleetClient {
        if let Ok(lease) = self.0.lock()
            && let Some((generation, _)) = lease.as_ref()
        {
            client.renewal = Some((self.clone(), *generation));
        }
        client
    }
}

impl FleetClient {
    pub(super) fn diff_json<T: DeserializeOwned>(
        &self,
        url: &url::Url,
        limit: u64,
    ) -> Result<T, Error> {
        self.retry_refused_diff(|client| client.get_json(url, limit, Error::InvalidResponse))
    }

    fn retry_refused_diff<T>(&self, read: impl Fn(&Self) -> Result<T, Error>) -> Result<T, Error> {
        match read(self) {
            Err(error @ (Error::TokenRefused | Error::Forbidden)) => {
                self.renewed().map_or(Err(error), |client| read(&client))
            }
            result => result,
        }
    }

    fn renewed(&self) -> Option<Self> {
        let (renewal, used) = self.renewal.as_ref()?;
        let latest = renewal.0.lock().ok()?;
        let (generation, client) = latest.as_ref()?;
        (*generation != *used && self.same_session_scope(client) && client.authorization().is_ok())
            .then(|| client.clone())
    }
}

#[cfg(test)]
mod tests {
    use std::{
        cell::Cell,
        time::{Duration, SystemTime},
    };

    use subspace_framework::core::Secret;

    use super::*;
    use crate::FleetAddress;

    fn client(token: &str) -> FleetClient {
        FleetClient::with_session(
            FleetAddress::parse("https://fleet.example.com").unwrap(),
            Secret::new(token),
            subspace_api_client::signed_in_generation(),
            SystemTime::now() + Duration::from_secs(60),
        )
    }

    #[test]
    fn a_late_diff_refusal_retries_once_with_the_same_scope_replacement() {
        let renewal = SessionRenewal::default();
        renewal.publish(1, client("first"));
        let old = renewal.client(client("first"));
        let reads = Cell::new(0);
        assert_eq!(
            old.retry_refused_diff(|client| {
                reads.set(reads.get() + 1);
                if client.token().unwrap().expose() == "first" {
                    renewal.publish(2, self::client("fresh"));
                    Err(Error::TokenRefused)
                } else {
                    Err::<(), _>(Error::Forbidden)
                }
            }),
            Err(Error::Forbidden),
        );
        assert_eq!(reads.get(), 2);
        renewal.clear();
        assert!(old.renewed().is_none());
    }
}
