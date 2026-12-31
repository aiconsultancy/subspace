//! Who is signed in, asked once and shared by every client of the account.

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

use ureq::Body;
use ureq::http::{Response, StatusCode};

use crate::{Backend, Client, Error, model::Me};

/// One question to the API. Whoever asks while it is out waits for its answer.
type Question = Arc<OnceLock<Result<Me, Error>>>;

#[derive(Clone, Default)]
pub(crate) struct WhoAmI(Arc<Mutex<Question>>);

/// What the clients of the native account share, with the account's lease.
static ACCOUNT: Mutex<Option<(u64, WhoAmI)>> = Mutex::new(None);

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// qual:allow(coupling, oi) reason: "Who is signed in is one answer of the client, kept with the rules for how long it holds."
impl Client {
    /// Who is signed in, and what the server has for them. One answer serves
    /// everyone who asks, until the access or the sign-in changes or the API
    /// refuses a request.
    pub fn me(&self) -> Result<Me, Error> {
        if self.backend == Backend::Nett {
            return self.nett_me();
        }
        let read = || self.get(&["me"], &[]);
        // Nothing tells a client without the update stream of a change.
        let me = if self.live {
            self.whoami.known(read)
        } else {
            read()
        }?;
        self.current()?;
        Ok(me)
    }

    /// Asks the API again, for a check that an earlier answer cannot give.
    pub fn me_afresh(&self) -> Result<Me, Error> {
        self.whoami.forget();
        self.me()
    }
}

impl WhoAmI {
    /// What the clients of the native account with `lease` share.
    pub(crate) fn of_account(lease: Option<u64>) -> Self {
        let Some(lease) = lease else {
            return Self::default();
        };
        let mut account = lock(&ACCOUNT);
        if account.as_ref().is_none_or(|(held, _)| *held != lease) {
            *account = None;
        }
        let (_, whoami) = account.get_or_insert_with(|| (lease, Self::default()));
        whoami.clone()
    }

    /// The answer held, or `read`'s. A failure is not kept: whoever asks after
    /// it reads again.
    fn known(&self, read: impl FnOnce() -> Result<Me, Error>) -> Result<Me, Error> {
        let question = lock(&self.0).clone();
        let answer = question.get_or_init(read).clone();
        let mut held = lock(&self.0);
        if answer.is_err() && Arc::ptr_eq(&held, &question) {
            *held = Question::default();
        }
        answer
    }

    /// Whoever asks next reads it again.
    pub(crate) fn forget(&self) {
        *lock(&self.0) = Question::default();
    }

    /// Passes `reply` on, and forgets the answer if it refuses the sign-in or
    /// its access.
    pub(crate) fn heed(
        &self,
        reply: Result<Response<Body>, ureq::Error>,
    ) -> Result<Response<Body>, ureq::Error> {
        let refusals = [StatusCode::UNAUTHORIZED, StatusCode::FORBIDDEN];
        if reply
            .as_ref()
            .is_ok_and(|reply| refusals.contains(&reply.status()))
        {
            self.forget();
        }
        reply
    }
}
