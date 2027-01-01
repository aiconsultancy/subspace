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

    /// Notes a stream that has opened, perhaps to another server, and tells of
    /// changes until it is dropped.
    pub(crate) fn watch(&self) -> Watch {
        let mut held = lock(&self.0);
        held.streams += 1;
        held.retire();
        Watch(self.clone())
    }

    fn names(&self) -> Option<Vec<String>> {
        lock(&self.0).names.clone()
    }

    fn revision(&self) -> u64 {
        lock(&self.0).revision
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
pub struct Watch(Features);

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
        let names = match self.features.names() {
            Some(names) => names,
            None => self.ask_features()?,
        };
        Ok(names.iter().any(|name| name == feature))
    }

    /// The same as the server says now, whatever it told another part of the
    /// app before.
    pub(crate) fn server_has_now(&self, feature: &str) -> Result<bool, Error> {
        let names = self.ask_features()?;
        Ok(names.iter().any(|name| name == feature))
    }

    /// Asks the server, and again when something overtakes its answer.
    fn ask_features(&self) -> Result<Vec<String>, Error> {
        loop {
            let revision = self.features.revision();
            let names = self.me()?.features;
            if self.features.keep(revision, &names) {
                return Ok(names);
            }
        }
    }

    /// Keeps the features as if an update stream were open, for as long as a
    /// test that counts requests holds the answer.
    #[cfg(any(test, feature = "test-support"))]
    // qual:test_helper
    #[must_use]
    pub fn open_stream(&self) -> Watch {
        self.features.watch()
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
