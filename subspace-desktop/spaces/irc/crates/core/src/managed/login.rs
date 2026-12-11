//! One server's issued login: asked for with that server's host and port,
//! kept in memory until shortly before it expires, and never asked for
//! again sooner than a minimum interval, or a growing wait after a failure.
//! A login is only ever offered to the server it was issued for. Its
//! lifetime, by the API's clock and never more than ten minutes, runs from
//! when it was asked for on the monotonic clock, so neither a fast or slow
//! local clock nor a slow answer lets it be used past its expiry. A kept
//! login belongs to the account the asking client acted for, and is never
//! offered through a client of another account, or one whose account was
//! superseded, nor is an answer that arrives after the switch.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use subspace_api_client::{Client, Error, IrcCredential};
use subspace_framework::core::Secret;

use crate::endpoint::Endpoint;

/// A kept login is asked for again this long before it expires.
const RENEW_BEFORE: Duration = Duration::from_secs(60);
/// The least time between two requests for one server.
const MIN_INTERVAL: Duration = Duration::from_secs(10);
/// The first wait after a failed request; each further failure doubles it.
const RETRY_FIRST: Duration = Duration::from_secs(5);
const RETRY_MAX: Duration = Duration::from_secs(300);
const RETRY_MAX_DOUBLINGS: u32 = 6;

/// The account a client acts for, as [`Client::account_key`] gives it.
type Account = u64;

/// A login for one connect to the server.
#[derive(Clone)]
pub struct Login {
    pub account: String,
    pub password: Secret,
    /// When it stops being accepted, on this computer's monotonic clock.
    pub valid_until: Instant,
}

/// Why no login is offered now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unavailable {
    /// The API refused or failed; [`Error::NotFound`] means it does not
    /// vouch for this server.
    Api(Error),
    /// The API answered with a login that had already expired.
    Expired,
    /// It is too soon to ask again.
    Waiting,
}

/// The login of the server at `host` and `port`, shared by its probe and
/// its connection's credential source.
pub struct ServerLogin {
    host: String,
    port: u16,
    held: Mutex<Held>,
}

#[derive(Default)]
struct Held {
    /// The kept login, with the account it was asked for.
    kept: Option<(Account, Login)>,
    asked_at: Option<Instant>,
    /// A request is under way; its answer is taken when it comes.
    asking: bool,
    failures: u32,
    retry_at: Option<Instant>,
}

/// What to do for a connect at a given moment.
#[derive(Debug, PartialEq, Eq)]
enum Step {
    /// Offer the kept login.
    Keep,
    /// Ask the API for a new one.
    Ask,
    /// Neither: it is too soon to ask and nothing usable is kept.
    Wait,
}

impl ServerLogin {
    pub fn new(endpoint: &Endpoint) -> Self {
        Self {
            host: endpoint.host.clone(),
            port: endpoint.port,
            held: Mutex::new(Held::default()),
        }
    }

    /// The server, as `host:port`.
    pub fn server(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }

    /// The login for a connect now, for the account `client` acts for:
    /// the kept one while it is fresh and was asked for that account, else
    /// a new one when the API may be asked. Nothing is offered through a
    /// client whose account was superseded. Blocking, without holding the
    /// lock while the API answers, so [`Self::forget`] never waits on it.
    pub fn login(&self, client: &Client) -> Result<Login, Unavailable> {
        self.ask(client).0
    }

    /// [`Self::login`], with whether a request to the API reached it:
    /// `None` when none was made, as when the kept login is offered.
    pub fn ask(&self, client: &Client) -> (Result<Login, Unavailable>, Option<bool>) {
        self.ask_with(
            client.account_key(),
            || !client.account_changed(),
            |host, port| client.irc_credential(host, port),
        )
    }

    /// [`Self::ask`] for `account`, while `current` says it is still the
    /// one signed in, with `fetch` asking the API.
    fn ask_with(
        &self,
        account: Account,
        current: impl Fn() -> bool,
        fetch: impl FnOnce(&str, u16) -> Result<IrcCredential, Error>,
    ) -> (Result<Login, Unavailable>, Option<bool>) {
        self.ask_between(account, current, Instant::now, Instant::now, fetch)
    }

    /// [`Self::ask_with`] on the model test's clock: `asked` is the time the
    /// request is sent and `received` the time its answer lands. The model
    /// host calls it to advance the clock across renewals and backoff.
    #[cfg(any(test, feature = "test-support"))]
    pub fn ask_at(
        &self,
        asked: Instant,
        received: Instant,
        account: Account,
        current: impl Fn() -> bool,
        fetch: impl FnOnce(&str, u16) -> Result<IrcCredential, Error>,
    ) -> (Result<Login, Unavailable>, Option<bool>) {
        self.ask_between(account, current, move || asked, move || received, fetch)
    }

    /// [`Self::ask`] with the clock the request's send and answer read.
    fn ask_between(
        &self,
        account: Account,
        current: impl Fn() -> bool,
        asked: impl FnOnce() -> Instant,
        received: impl FnOnce() -> Instant,
        fetch: impl FnOnce(&str, u16) -> Result<IrcCredential, Error>,
    ) -> (Result<Login, Unavailable>, Option<bool>) {
        let superseded = (Err(Unavailable::Api(Error::SignInNeeded)), None);
        let now = asked();
        {
            let mut held = self.held();
            if !current() {
                return superseded;
            }
            match held.step(now, account) {
                Step::Keep => {
                    let kept = held.login(now, account);
                    return (kept.ok_or(Unavailable::Waiting), None);
                }
                Step::Wait => return (Err(Unavailable::Waiting), None),
                Step::Ask => held.begin(now),
            }
        }
        let answer = fetch(&self.host, self.port);
        let reached = Some(!answer.as_ref().is_err_and(Error::is_unreachable));
        let mut held = self.held();
        if !current() {
            // The account changed while the API answered: the login was
            // issued for the previous one, so it is neither kept nor given.
            held.asking = false;
            return (superseded.0, reached);
        }
        let taken = held.take(answer, (account, now), received());
        (taken, reached)
    }

    /// Whether a request is under way. The model host checks that it always
    /// returns to `false` once a fetch settles.
    #[cfg(any(test, feature = "test-support"))]
    // qual:test_helper
    pub fn asking(&self) -> bool {
        self.held().asking
    }

    /// Lets the next request go now, as Reload asks, rather than after the
    /// wait a failure set. The shortest gap between requests still holds.
    pub fn retry_now(&self) {
        self.held().retry_at = None;
    }

    /// The server refused the kept login: drop it, so the next connect
    /// asks again once that is allowed.
    pub fn forget(&self) {
        self.forget_at_inner(Instant::now());
    }

    /// [`Self::forget`] on the model test's clock, so the wait it sets is the
    /// one the model advances across.
    #[cfg(any(test, feature = "test-support"))]
    pub fn forget_at(&self, now: Instant) {
        self.forget_at_inner(now);
    }

    fn forget_at_inner(&self, now: Instant) {
        let mut held = self.held();
        held.kept = None;
        held.fail(now);
    }

    fn held(&self) -> std::sync::MutexGuard<'_, Held> {
        self.held
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl Held {
    /// What to do for a caller acting for `account` at `now`. A login kept
    /// for another account counts as none.
    fn step(&self, now: Instant, account: Account) -> Step {
        let fresh = |kept: &Login| now + RENEW_BEFORE < kept.valid_until;
        if self.kept(account).is_some_and(fresh) {
            return Step::Keep;
        }
        let too_soon = self.asking
            || self.retry_at.is_some_and(|at| now < at)
            || self
                .asked_at
                .is_some_and(|at| now.saturating_duration_since(at) < MIN_INTERVAL);
        match (too_soon, self.login(now, account)) {
            (false, _) => Step::Ask,
            // Too soon to renew, but the kept login has not expired yet.
            (true, Some(_)) => Step::Keep,
            (true, None) => Step::Wait,
        }
    }

    /// The kept login, when it was asked for `account`.
    fn kept(&self, account: Account) -> Option<&Login> {
        self.kept
            .as_ref()
            .filter(|(kept, _)| *kept == account)
            .map(|(_, login)| login)
    }

    /// The kept login for `account`, while it has not expired at `now`.
    fn login(&self, now: Instant, account: Account) -> Option<Login> {
        self.kept(account)
            .filter(|kept| now < kept.valid_until)
            .cloned()
    }

    fn begin(&mut self, now: Instant) {
        self.asking = true;
        self.asked_at = Some(now);
    }

    /// Takes the API's `answer` to a request made for an account at a time
    /// (`asked`) and received at `received`. A failed renewal keeps
    /// offering that account's kept login while it has not expired, unless
    /// the API says the device was revoked: then nothing is kept.
    fn take(
        &mut self,
        answer: Result<IrcCredential, Error>,
        (account, asked): (Account, Instant),
        received: Instant,
    ) -> Result<Login, Unavailable> {
        self.asking = false;
        let unavailable = match answer {
            Ok(credential) if !credential.valid_for.is_zero() => {
                return Ok(self.keep(credential, account, asked));
            }
            Ok(_) => Unavailable::Expired,
            Err(error) => Unavailable::Api(error),
        };
        self.fail(asked);
        if unavailable == Unavailable::Api(Error::DeviceRevoked) {
            self.kept = None;
            return Err(unavailable);
        }
        self.login(received, account).ok_or(unavailable)
    }

    /// Keeps `credential` for `account`, lasting from `asked`, when its
    /// request was sent.
    fn keep(&mut self, credential: IrcCredential, account: Account, asked: Instant) -> Login {
        self.failures = 0;
        self.retry_at = None;
        let login = Login {
            account: credential.account,
            password: credential.password,
            valid_until: asked + credential.valid_for,
        };
        self.kept = Some((account, login.clone()));
        login
    }

    fn fail(&mut self, now: Instant) {
        let doublings = self.failures.min(RETRY_MAX_DOUBLINGS);
        self.failures = self.failures.saturating_add(1);
        self.retry_at = Some(now + RETRY_FIRST.saturating_mul(1 << doublings).min(RETRY_MAX));
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use subspace_api_client::{Error, IrcCredential};
    use subspace_framework::core::Secret;

    use super::{Account, Held, RETRY_FIRST, ServerLogin, Step, Unavailable};
    use crate::endpoint::Endpoint;

    /// The accounts the tests act for.
    const ADA: Account = 1;
    const BOB: Account = 2;

    fn server() -> ServerLogin {
        ServerLogin::new(&Endpoint::parse("ircs://irc.example.test:6697").unwrap())
    }

    fn credential(valid_for: Duration) -> Result<IrcCredential, Error> {
        Ok(IrcCredential {
            account: "ada".into(),
            password: Secret::new("sirc1.xxxxxxxx"),
            // Far in the past by the local clock: only `valid_for` counts.
            expires_at: chrono::DateTime::UNIX_EPOCH,
            valid_for,
        })
    }

    fn asked(held: &mut Held, now: Instant) {
        assert_eq!(held.step(now, ADA), Step::Ask);
        held.begin(now);
    }

    #[test]
    fn a_login_is_kept_until_a_minute_before_it_lapses_from_when_it_was_asked_for() {
        let now = Instant::now();
        let mut held = Held::default();
        asked(&mut held, now);
        // The answer took half a minute; the login lasts from the request.
        let received = now + Duration::from_secs(30);
        let login = held.take(credential(Duration::from_secs(600)), (ADA, now), received);
        assert_eq!(login.map(|login| login.account), Ok("ada".into()));
        assert_eq!(held.step(now + Duration::from_secs(300), ADA), Step::Keep);
        assert_eq!(
            held.step(now + Duration::from_secs(541), ADA),
            Step::Ask,
            "renewed a minute before it lapses"
        );
    }

    #[test]
    fn a_failed_renewal_keeps_offering_the_unexpired_login() {
        let now = Instant::now();
        let mut held = Held::default();
        asked(&mut held, now);
        assert!(
            held.take(credential(Duration::from_secs(600)), (ADA, now), now)
                .is_ok()
        );
        let renew = now + Duration::from_secs(560);
        asked(&mut held, renew);
        let kept = held.take(Err(Error::Network), (ADA, renew), renew);
        assert_eq!(kept.map(|login| login.account), Ok("ada".into()));
        assert_eq!(held.step(renew + Duration::from_secs(1), ADA), Step::Keep);
        let lapsed = now + Duration::from_secs(601);
        assert!(held.login(lapsed, ADA).is_none(), "not once it lapses");
        assert_eq!(held.step(lapsed, ADA), Step::Ask);
    }

    #[test]
    fn a_revoked_device_drops_the_kept_login_and_reports_the_revocation() {
        let now = Instant::now();
        let mut held = Held::default();
        asked(&mut held, now);
        assert!(
            held.take(credential(Duration::from_secs(600)), (ADA, now), now)
                .is_ok()
        );
        let renew = now + Duration::from_secs(560);
        asked(&mut held, renew);
        let revoked = held.take(Err(Error::DeviceRevoked), (ADA, renew), renew);
        assert_eq!(revoked.err(), Some(Unavailable::Api(Error::DeviceRevoked)));
        assert!(held.kept.is_none(), "nothing is kept for a revoked device");
        assert_eq!(held.step(renew + Duration::from_secs(1), ADA), Step::Wait);
    }

    #[test]
    fn a_desktop_client_never_sees_revocation_and_keeps_its_login() {
        use std::io::{Read as _, Write as _};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let api = format!("http://{}/api", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 4096];
            let _ = stream.read(&mut request).unwrap();
            stream
                .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}")
                .unwrap();
        });
        let client = subspace_api_client::Client::loopback(&api, None).unwrap();
        let login = server_login_renewing(client.account_key());
        let (answer, reached) = login.ask(&client);
        server.join().unwrap();
        assert_eq!(reached, Some(true));
        assert_eq!(
            answer.map(|login| login.account),
            Ok("ada".into()),
            "a refused renewal keeps offering the unexpired login"
        );
    }

    /// A server login whose kept login, for `account`, is due for renewal.
    fn server_login_renewing(account: Account) -> ServerLogin {
        let login = server();
        let asked = Instant::now()
            .checked_sub(Duration::from_secs(560))
            .unwrap();
        login
            .held()
            .take(
                credential(Duration::from_secs(600)),
                (account, asked),
                asked,
            )
            .unwrap();
        login
    }

    #[test]
    fn requests_are_spaced_and_back_off_after_failures() {
        let now = Instant::now();
        let mut held = Held::default();
        asked(&mut held, now);
        let failed = held.take(Err(Error::Network), (ADA, now), now);
        assert_eq!(failed.err(), Some(Unavailable::Api(Error::Network)));
        assert_eq!(held.step(now + Duration::from_secs(4), ADA), Step::Wait);
        let again = now + Duration::from_secs(10);
        asked(&mut held, again);
        let _ = held.take(Err(Error::UnexpectedStatus(503)), (ADA, again), again);
        assert_eq!(
            held.step(again + Duration::from_secs(9), ADA),
            Step::Wait,
            "the wait doubles"
        );
        assert_eq!(held.step(again + Duration::from_secs(10), ADA), Step::Ask);
    }

    #[test]
    fn one_request_at_a_time_and_an_expired_answer_is_refused() {
        let now = Instant::now();
        let mut held = Held::default();
        asked(&mut held, now);
        assert_eq!(
            held.step(now, ADA),
            Step::Wait,
            "while a request is under way"
        );
        let expired = held.take(credential(Duration::ZERO), (ADA, now), now);
        assert_eq!(expired.err(), Some(Unavailable::Expired));
        assert!(held.kept.is_none());
        assert_eq!(held.step(now, ADA), Step::Wait, "and backs off");
    }

    #[test]
    fn only_a_request_made_says_whether_the_api_was_reached() {
        // Nothing listens on the discard port on loopback.
        let client = subspace_api_client::Client::loopback("http://127.0.0.1:9/api", None).unwrap();
        let login = server();
        let (answer, reached) = login.ask(&client);
        assert_eq!(answer.err(), Some(Unavailable::Api(Error::Network)));
        assert_eq!(reached, Some(false), "asked, and the API was not reached");
        let (answer, reached) = login.ask(&client);
        assert_eq!(answer.err(), Some(Unavailable::Waiting));
        assert_eq!(reached, None, "too soon: nothing was asked");
        // A fresh kept login is offered without asking.
        let now = Instant::now();
        login
            .held()
            .take(
                credential(Duration::from_secs(600)),
                (client.account_key(), now),
                now,
            )
            .unwrap();
        let (answer, reached) = login.ask(&client);
        assert!(answer.is_ok());
        assert_eq!(reached, None);
        let other = client.account_key().wrapping_add(1);
        let (answer, reached) = login.ask_with(other, || true, |_, _| unreachable!("too soon"));
        assert_eq!(
            answer.err(),
            Some(Unavailable::Waiting),
            "never the kept login of another account"
        );
        assert_eq!(reached, None);
    }

    #[test]
    fn reload_lets_the_next_request_go_without_the_failure_s_wait() {
        let mut now = Instant::now();
        let mut held = Held::default();
        // Three failures in a row: the next request waits 20 seconds.
        for _ in 0..3 {
            asked(&mut held, now);
            assert!(held.take(Err(Error::Network), (ADA, now), now).is_err());
            now += Duration::from_secs(30);
        }
        now -= Duration::from_secs(30);
        let past_gap = now + Duration::from_secs(11);
        assert_eq!(
            held.step(past_gap, ADA),
            Step::Wait,
            "still the failure's wait"
        );
        held.retry_at = None;
        assert_eq!(held.step(past_gap, ADA), Step::Ask, "Reload asks now");
        let soon = now + Duration::from_secs(2);
        assert_eq!(
            held.step(soon, ADA),
            Step::Wait,
            "the shortest gap still holds"
        );
    }

    #[test]
    fn forgetting_at_a_given_time_holds_the_next_request_like_forgetting_now() {
        let now = Instant::now();
        let by_clock = server();
        let by_now = server();
        for login in [&by_clock, &by_now] {
            login
                .held()
                .take(credential(Duration::from_secs(600)), (ADA, now), now)
                .unwrap();
        }
        by_clock.forget_at(now);
        by_now.forget();
        assert_eq!(by_clock.held().retry_at, Some(now + RETRY_FIRST));
        for login in [&by_clock, &by_now] {
            assert!(login.held().kept.is_none(), "the kept login goes");
            assert_eq!(
                login.held().step(now + Duration::from_secs(1), ADA),
                Step::Wait,
                "the failure's wait holds"
            );
            assert_eq!(
                login
                    .held()
                    .step(now + RETRY_FIRST + Duration::from_secs(1), ADA),
                Step::Ask,
                "and it ends after the first wait"
            );
        }
    }

    #[test]
    fn a_kept_login_is_never_offered_for_another_account() {
        let now = Instant::now();
        let mut held = Held::default();
        asked(&mut held, now);
        assert!(
            held.take(credential(Duration::from_secs(600)), (ADA, now), now)
                .is_ok()
        );
        let later = now + Duration::from_secs(1);
        assert_eq!(held.step(later, ADA), Step::Keep);
        assert!(held.login(later, BOB).is_none(), "not the next account's");
        assert_eq!(
            held.step(later, BOB),
            Step::Wait,
            "too soon to ask, and nothing kept for it"
        );
        let past_gap = now + Duration::from_secs(11);
        assert_eq!(held.step(past_gap, BOB), Step::Ask);
    }

    #[test]
    fn an_answer_after_an_account_switch_is_neither_given_nor_kept() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let login = server();
        let ada_signed_in = AtomicBool::new(true);
        let (answer, reached) = login.ask_with(
            ADA,
            || ada_signed_in.load(Ordering::SeqCst),
            |_, _| {
                // Bob signs in while the API answers Ada's request.
                ada_signed_in.store(false, Ordering::SeqCst);
                let (pending, asked) =
                    login.ask_with(BOB, || true, |_, _| unreachable!("one at a time"));
                assert_eq!(pending.err(), Some(Unavailable::Waiting));
                assert_eq!(asked, None);
                credential(Duration::from_secs(600))
            },
        );
        assert_eq!(
            answer.err(),
            Some(Unavailable::Api(Error::SignInNeeded)),
            "not given to Ada's superseded client"
        );
        assert_eq!(reached, Some(true));
        assert!(login.held().kept.is_none(), "nor kept for anyone");
        let (bob, _) = login.ask_with(BOB, || true, |_, _| unreachable!("too soon"));
        assert_eq!(bob.err(), Some(Unavailable::Waiting), "Bob never gets it");
        // A login kept for Ada is not given through her superseded client.
        let now = Instant::now();
        login
            .held()
            .take(credential(Duration::from_secs(600)), (ADA, now), now)
            .unwrap();
        let (stale, _) = login.ask_with(ADA, || false, |_, _| unreachable!("not asked"));
        assert_eq!(stale.err(), Some(Unavailable::Api(Error::SignInNeeded)));
    }

    #[test]
    fn account_switch_while_waiting_for_cache_lock_never_returns_a_login() {
        use std::sync::atomic::{AtomicBool, Ordering};

        use std::sync::mpsc;

        let login = server();
        let current = AtomicBool::new(true);
        let now = Instant::now();
        let mut held = login.held();
        held.take(credential(Duration::from_secs(600)), (ADA, now), now)
            .unwrap();
        let (started, begun) = mpsc::channel();
        std::thread::scope(|scope| {
            let task = scope.spawn(|| {
                started.send(()).unwrap();
                login.ask_with(
                    ADA,
                    || current.load(Ordering::SeqCst),
                    |_, _| unreachable!("cached"),
                )
            });
            begun.recv().unwrap();
            // The task has started and has not returned while this thread holds
            // the cache lock; std does not expose a blocked state.
            for _ in 0..10_000 {
                assert!(!task.is_finished(), "the task returned under the lock");
                std::thread::yield_now();
            }
            current.store(false, Ordering::SeqCst);
            drop(held);
            let (answer, reached) = task.join().unwrap();
            assert_eq!(answer.err(), Some(Unavailable::Api(Error::SignInNeeded)));
            assert_eq!(reached, None);
        });
    }

    #[test]
    fn account_switch_while_answer_waits_for_cache_lock_discards_it() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{TryLockError, mpsc};

        let login = server();
        let current = AtomicBool::new(true);
        let (fetched, wait) = mpsc::channel();
        let (resume, resumed) = mpsc::channel();
        std::thread::scope(|scope| {
            let login = &login;
            let current = &current;
            let task = scope.spawn(move || {
                login.ask_with(
                    ADA,
                    || {
                        assert!(
                            matches!(login.held.try_lock(), Err(TryLockError::WouldBlock)),
                            "the check runs under the cache lock"
                        );
                        current.load(Ordering::SeqCst)
                    },
                    |_, _| {
                        fetched.send(()).unwrap();
                        resumed.recv().unwrap();
                        credential(Duration::from_secs(600))
                    },
                )
            });
            wait.recv().unwrap();
            // The switch happens without this thread taking the cache lock,
            // so a `WouldBlock` from the check can only be the task's own hold.
            current.store(false, Ordering::SeqCst);
            resume.send(()).unwrap();
            let (answer, reached) = task.join().unwrap();
            assert_eq!(answer.err(), Some(Unavailable::Api(Error::SignInNeeded)));
            assert_eq!(reached, Some(true));
            assert!(login.held().kept.is_none());
        });
    }
}
