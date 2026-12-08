//! The API calls behind Pair a phone or tablet. They sit behind a trait so
//! the flow can be tested without a server.
use std::sync::Arc;
use std::time::Instant;

use subspace_api_client::{Client, Error};
use url::Url;
use uuid::Uuid;

use super::phone::{self, Cancelled, Failure, Issued, Status};

/// One account's pairing calls. Each blocks, so run them off the app thread.
pub(super) trait PairingApi: Send + Sync {
    /// Requests an invite, managed by `coordinator` when given.
    fn issue(&self, coordinator: Option<&str>) -> Issued;
    fn status(&self, id: Uuid) -> Status;
    fn cancel(&self, id: Uuid) -> Cancelled;
}

/// Connects as the signed-in account, or `None` when there is none.
pub(super) type Connect = fn() -> Option<Arc<dyn PairingApi>>;

/// The production calls, bound to the account whose client issued them: a
/// client refuses every request once its account has changed.
struct ClientApi(Client);

pub(super) fn connect() -> Option<Arc<dyn PairingApi>> {
    let api: Arc<dyn PairingApi> = Arc::new(ClientApi(Client::new().ok()?));
    Some(api)
}

impl PairingApi for ClientApi {
    fn issue(&self, coordinator: Option<&str>) -> Issued {
        let api_pem = crate::enrolment::api_ca_pem();
        let irc_pem = crate::enrolment::irc_ca_pem();
        let ca = match phone::pairing_root(api_pem.as_deref(), irc_pem.as_deref()) {
            Ok(ca) => ca,
            Err(failure) => return Issued::failed(failure),
        };
        let Some(origin) = link_api_origin(&self.0) else {
            return Issued::failed(Failure::InvalidLink);
        };
        match self.0.issue_phone_invite(coordinator) {
            Ok((invite, time_left)) => {
                let deadline = phone::deadline(Instant::now(), time_left);
                phone::issued(&invite, deadline, &origin, coordinator, ca.as_deref())
            }
            Err(_) => Issued::failed(Failure::Issue),
        }
    }

    fn status(&self, id: Uuid) -> Status {
        match self.0.own_pairing_invite(id) {
            Ok(record) => Status::from_record(record),
            Err(Error::NotFound) => Status::Gone,
            Err(_) => Status::Pending,
        }
    }

    fn cancel(&self, id: Uuid) -> Cancelled {
        cancelled(self.0.cancel_own_pairing_invite(id))
    }
}

/// Statuses below this are the caller's problem, so retrying cannot help.
const FIRST_SERVER_ERROR: u16 = 500;
/// Request Timeout and Too Many Requests: the same request may succeed later.
const RETRY_LATER: [u16; 2] = [408, 429];

/// A failed request is retried only when the API may answer next time.
pub(super) fn cancelled(result: Result<(), Error>) -> Cancelled {
    match result {
        Ok(()) => Cancelled::Settled,
        Err(Error::Network) => Cancelled::Retry,
        Err(Error::UnexpectedStatus(status))
            if status >= FIRST_SERVER_ERROR || RETRY_LATER.contains(&status) =>
        {
            Cancelled::Retry
        }
        Err(_) => Cancelled::Abandon,
    }
}

/// The API origin the phone uses. A capture build talks to a loopback HTTP
/// fixture, which no pairing link may name, so it shows a fictional origin.
fn link_api_origin(api: &Client) -> Option<Url> {
    #[cfg(feature = "capture")]
    if crate::capturing() {
        return Url::parse("https://api.example.test").ok();
    }
    Url::parse(api.api_origin()).ok()
}
