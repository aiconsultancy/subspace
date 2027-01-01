//! The features that the server names for the signed-in account. They choose
//! a request's route and nothing else. Who somebody is and what they may see
//! is asked for each time, with [`Client::me`].

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use ureq::http::StatusCode;

use crate::{Client, Error};

/// One answer for all clients of a sign-in.
#[derive(Clone, Default)]
pub(crate) struct Features(Arc<Mutex<Held>>);

#[derive(Default)]
struct Held {
    /// The update streams that are open. Nothing else tells of a change, so
    /// without one no answer is kept.
    streams: usize,
    /// Moves when the answer may have changed. One asked for before is not
    /// used.
    revision: u64,
    names: Option<Vec<String>>,
}

impl Held {
    fn retire(&mut self) {
        self.revision += 1;
        self.names = None;
    }
}

/// The newest native sign-in, by its lease, and what its clients share.
static NEWEST: Mutex<Option<(u64, Features)>> = Mutex::new(None);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// What the clients with `lease` share, given the `newest` sign-in so far.
/// Leases only rise, so a client with an older one came late and keeps its
/// answers to itself.
fn shared(newest: &mut Option<(u64, Features)>, lease: Option<u64>) -> Features {
    let Some(lease) = lease else {
        return Features::default();
    };
    match newest {
        Some((held, features)) if *held == lease => features.clone(),
        Some((held, _)) if *held > lease => Features::default(),
        _ => newest.insert((lease, Features::default())).1.clone(),
    }
}

impl Features {
    pub(crate) fn of_lease(lease: Option<u64>) -> Self {
        shared(&mut lock(&NEWEST), lease)
    }

    /// Whoever asks next asks the server.
    pub(crate) fn retire(&self) {
        lock(&self.0).retire();
    }

    /// A refused sign-in or a refused request may come with other features.
    pub(crate) fn heed(&self, status: StatusCode) {
        if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
            self.retire();
        }
    }

    /// Notes a stream that would tell of a change for as long as it is open.
    pub(crate) fn watch(&self) -> Watch {
        lock(&self.0).streams += 1;
        Watch(self.clone())
    }

    fn held(&self) -> (u64, Option<Vec<String>>) {
        let held = lock(&self.0);
        (held.revision, held.names.clone())
    }

    /// Keeps `names`, asked for at `revision`, while a stream is open.
    /// Returns whether they still hold.
    fn keep(&self, revision: u64, names: &[String]) -> bool {
        let mut held = lock(&self.0);
        let current = held.revision == revision;
        if current && held.streams > 0 {
            held.names = Some(names.to_owned());
        }
        current
    }
}

/// An open update stream.
pub(crate) struct Watch(Features);

impl Watch {
    /// The stream opened, perhaps to another server, or told of a change.
    pub(crate) fn told(&self) {
        self.0.retire();
    }
}

impl Drop for Watch {
    fn drop(&mut self) {
        let mut held = lock(&self.0.0);
        held.streams -= 1;
        held.retire();
    }
}

impl Client {
    /// Whether the server has `feature` for the signed-in account.
    pub(crate) fn server_has(&self, feature: &str) -> Result<bool, Error> {
        let has = |names: &[String]| names.iter().any(|name| name == feature);
        loop {
            let (revision, held) = self.features.held();
            if let Some(names) = held {
                return Ok(has(&names));
            }
            let names = self.me()?.features;
            if self.features.keep(revision, &names) {
                return Ok(has(&names));
            }
        }
    }

    /// Keeps the features as if an update stream were open, for tests that
    /// count requests.
    #[cfg(any(test, feature = "test-support"))]
    // qual:test_helper
    pub fn with_open_stream(self) -> Self {
        std::mem::forget(self.features.watch());
        self
    }
}

#[cfg(test)]
mod tests {
    use super::{Features, shared};

    fn same(one: &Features, other: &Features) -> bool {
        std::sync::Arc::ptr_eq(&one.0, &other.0)
    }

    #[test]
    fn only_the_clients_of_one_sign_in_share_an_answer() {
        let mut newest = None;
        let first = shared(&mut newest, Some(1));
        assert!(same(&first, &shared(&mut newest, Some(1))));
        let second = shared(&mut newest, Some(2));
        assert!(!same(&first, &second));
        // A client of the first sign-in that comes late replaces nothing.
        assert!(!same(&second, &shared(&mut newest, Some(1))));
        assert!(same(&second, &shared(&mut newest, Some(2))));
        assert!(!same(
            &shared(&mut newest, None),
            &shared(&mut newest, None)
        ));
    }
}
