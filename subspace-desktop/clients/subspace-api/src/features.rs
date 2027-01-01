//! The features that the server names for the signed-in account. They choose
//! a request's route and nothing else. Who somebody is and what they may see
//! is asked for each time, with [`Client::me`].

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::SystemTime;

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
    /// Kept after the last stream ended, for one that goes on from there.
    names: Option<Vec<String>>,
    /// How many reads have failed for a reason that may pass.
    failures: u64,
    #[cfg(test)]
    later: std::time::Duration,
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

    /// Notes a read that failed. What it was to bring may still show as it
    /// was, so the next stream reads everything again.
    pub(crate) fn missed(&self, error: Error) {
        if error.is_transient() || error == Error::SignInNeeded {
            lock(&self.0).failures += 1;
        }
    }

    /// The time, and how many reads have failed until now.
    pub(crate) fn reads(&self) -> (SystemTime, u64) {
        let held = lock(&self.0);
        let now = SystemTime::now();
        #[cfg(test)]
        let now = now + held.later;
        (now, held.failures)
    }

    /// Lets time pass for the streams of these clients.
    #[cfg(test)]
    pub(crate) fn wait(&self, time: std::time::Duration) {
        lock(&self.0).later += time;
    }

    /// Notes a stream that has opened and tells of changes until it is dropped.
    /// Unless it `resumed`, it may be another server's, and changes may have
    /// been missed.
    pub(crate) fn watch(&self, resumed: bool) -> Watch {
        let mut held = lock(&self.0);
        held.streams += 1;
        if !resumed {
            held.retire();
        }
        Watch(self.clone())
    }

    fn names(&self) -> Option<Vec<String>> {
        let held = lock(&self.0);
        held.names.clone().filter(|_| held.streams > 0)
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
        lock(&self.0.0).streams -= 1;
    }
}

impl Client {
    /// The features of the signed-in account, as the server last said while
    /// that holds.
    pub(crate) fn known_features(&self) -> Result<Vec<String>, Error> {
        self.features
            .names()
            .map_or_else(|| self.ask_features(), Ok)
    }

    /// The same as the server says now, whatever it told another part of the
    /// app before. Asks again when something overtakes the answer.
    pub(crate) fn ask_features(&self) -> Result<Vec<String>, Error> {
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
        self.features.watch(false)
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
