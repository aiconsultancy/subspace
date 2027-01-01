//! Blocking calls a view makes beside the hub's own reads, with the hub's
//! account and organisation, such as the notification inbox's.

use super::{Hub, ScopeGeneration, lock};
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

    /// How many hints have arrived for the projects that are followed. A
    /// reader of something the stream does not carry reads again when this
    /// moves past the count it last saw. Cheap: no snapshot.
    pub fn hints(&self) -> u64 {
        lock(&self.0.state).snapshot.hints.followed
    }

    /// The same for a reader of the person's notifications, which also change
    /// while no project is followed.
    pub fn inbox_hints(&self) -> u64 {
        lock(&self.0.state).snapshot.hints.all
    }

    /// How often the API has said that the projects, initiatives or fleets
    /// changed, which the hub's reader of them should read again.
    pub fn directory_changes(&self) -> u64 {
        lock(&self.0.state).snapshot.hints.directory
    }

    /// The snapshot's scope epoch, which moves when the update stream says
    /// access may have changed: on NETT also at every end of a live stream.
    /// Cheap: no snapshot.
    pub fn scope_epoch(&self) -> u64 {
        lock(&self.0.state).snapshot.scope_epoch
    }

    /// The snapshot's scope generation, which moves only when what the
    /// account may see has changed, or the hub stops. Cheap: no snapshot.
    pub fn generation(&self) -> ScopeGeneration {
        lock(&self.0.state).snapshot.generation
    }

    /// Reads the access again, as the hub does each time a stream opens.
    #[cfg(any(test, feature = "test-support"))]
    // qual:test_helper
    pub fn recheck_access_for_test(&self) {
        super::live::recheck_access(&self.0);
    }

    /// Says that the projects, initiatives or fleets changed, as a stream does.
    #[cfg(feature = "test-support")]
    // qual:test_helper
    pub fn announce_directory_for_test(&self) {
        lock(&self.0.state).snapshot.hints.directory += 1;
    }

    /// Moves the scope epoch alone, as NETT's update stream does at each end
    /// of a live stream.
    #[cfg(feature = "test-support")]
    // qual:test_helper
    pub fn announce_scope_for_test(&self) {
        lock(&self.0.state).announce_scope();
    }
}
