//! Blocking calls a view makes beside the hub's own reads, with the hub's
//! account and organisation, such as the notification inbox's.

use super::{Hub, lock};
use crate::{Client, Error};

impl Hub {
    /// Runs `call` with this hub's client while the hub runs, and refuses
    /// its answer if the account or organisation changed meanwhile. For
    /// reads and writes the hub does not hold, such as notifications.
    pub fn call<T>(&self, call: impl FnOnce(&Client) -> Result<T, Error>) -> Result<T, Error> {
        if !lock(&self.0.state).is_running() {
            return Err(Error::SignInNeeded);
        }
        let value = call(&self.0.client)?;
        self.0.client.current()?;
        Ok(value)
    }

    /// How many update-stream hints have arrived. A reader of something the
    /// stream does not carry, such as the notification counts, reads again
    /// when this moves past the count it last saw. Cheap: no snapshot.
    pub fn hints(&self) -> u64 {
        lock(&self.0.state).snapshot.hints
    }

    /// The snapshot's scope epoch, which moves when the update stream says
    /// access changed. Cheap: no snapshot.
    pub fn scope_epoch(&self) -> u64 {
        lock(&self.0.state).snapshot.scope_epoch
    }
}
