//! A Tear model of the shared IRC server-login cache.
//!
//! One `ServerLogin` is asked for a login by two accounts in turn, at a clock
//! the model moves, with answers the model chooses: a fresh login, a
//! zero-lifetime login, a revoked device or a network failure. The model
//! checks that a login is only ever offered to the account it was issued for,
//! that a revocation drops what was kept, and that requests keep the minimum
//! interval and the failure backoff.
//!
//! The host drives `ServerLogin::ask_at`, the test-support seam in
//! `managed/login.rs`: the account a client acts for comes from the native
//! app, which the desktop cannot vary in-process. The cache must survive an
//! account switch while a fetch is out and an account asking for another's
//! kept login, so the model sets both at the clock it controls.
//!
//! Planted bug `return-superseded-login` keys the kept login by the server
//! alone, as the cache did before it was scoped to the account: a login asked
//! for Ada is then offered to Bob, and `login-account` fails.

// qual:allow(srp, file_length=420) reason: "One model host and its fixture read best whole; splitting the rules from the host they check hides the invariant."

use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use subspace_api_client::{Error, IrcCredential};
use subspace_framework::core::Secret;
use subspace_irc_core::endpoint::Endpoint;
use subspace_irc_core::managed::login::{Login, ServerLogin, Unavailable};
use tear_host::{
    Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World, parallel_round, serve_tests,
};

/// The bug `--plant-bug` turns on.
const BUG: &str = "return-superseded-login";
/// The least time between two requests, from the cache's own rules.
const MIN_INTERVAL_MS: u64 = 10_000;
/// The first wait after a failure, from the cache's own rules.
const RETRY_FIRST_MS: u64 = 5_000;
/// A login kept for ten minutes, the longest the API issues.
const LOGIN_MS: u64 = 600_000;

/// Ada's account, and Bob's: the two the model acts for.
const ADA: u64 = 1;
const BOB: u64 = 2;

/// The account name the API issues for each account.
const fn name(account: u64) -> &'static str {
    if account == ADA { "ada" } else { "bob" }
}

/// The other of the two accounts.
const fn other(account: u64) -> u64 {
    if account == ADA { BOB } else { ADA }
}

/// What the API answers a login request with.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Answer {
    /// A login for the asking account, valid for ten minutes from the request.
    Login,
    /// A login that had already expired: zero lifetime.
    Expired,
    /// The device was revoked.
    Revoked,
    /// The API could not be reached.
    Network,
}

/// What the model may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum LoginAction {
    /// Move the model's clock on.
    Advance { ms: u64 },
    /// Sign in as another account.
    Switch { account: u64 },
    /// Ask for a login as `account`, with the API answering `answer`.
    Ask { account: u64, answer: Answer },
    /// Ask as `account`, and sign in as `next` while the API answers.
    AskAcrossSwitch {
        account: u64,
        next: u64,
        answer: Answer,
    },
    /// The server refused the kept login.
    Forget,
    /// Reload lets the next request go now.
    RetryNow,
}

/// What one ask answered, without the password.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskReply {
    /// The account the ask was made for.
    pub asked: u64,
    /// The account signed in when the answer landed.
    pub signed_in: u64,
    /// The model clock when the request was sent.
    pub asked_at_ms: u64,
    /// The account name of the login offered, when one was.
    pub login: Option<String>,
    /// When the offered login stops being accepted, in model milliseconds.
    pub valid_until_ms: Option<u64>,
    /// Why no login was offered, as `Unavailable` names it.
    pub unavailable: Option<String>,
    /// Whether the API was asked, and reached when it was.
    pub reached: Option<bool>,
    /// What the API answered, when it was asked.
    pub answer: Option<Answer>,
}

/// One action's answer: none, or what the cache answered one or two asks.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginReply {
    pub asks: Vec<AskReply>,
}

/// The login cache and the clock and account the model drives it with.
pub struct LoginApp {
    login: ServerLogin,
    origin: Instant,
    clock_ms: Mutex<u64>,
    signed_in: Mutex<u64>,
    bug: bool,
}

impl LoginApp {
    /// The model clock's current instant.
    fn now(&self) -> Instant {
        self.origin + Duration::from_millis(self.clock_ms())
    }

    /// The model clock, in milliseconds since the trial opened.
    fn clock_ms(&self) -> u64 {
        *self.clock_ms.lock().unwrap()
    }

    /// Moves the clock on by `ms`.
    fn advance(&self, ms: u64) {
        *self.clock_ms.lock().unwrap() += ms;
    }

    /// The account this trial is signed in as.
    fn account(&self) -> u64 {
        *self.signed_in.lock().unwrap()
    }

    /// Signs in as `account`.
    fn switch(&self, account: u64) {
        *self.signed_in.lock().unwrap() = account;
    }

    /// The cache key for `account`. The planted bug keys the cache by the
    /// server alone, so one account's login is kept for the next.
    const fn cache_key(&self, account: u64) -> u64 {
        if self.bug { 0 } else { account }
    }

    /// Asks the cache for a login as `account`. `switch_to` signs in as
    /// another account while the API answers.
    fn ask(&self, account: u64, answer: Answer, switch_to: Option<u64>) -> AskReply {
        let asked_at = self.clock_ms();
        let (result, reached) = self.login.ask_at(
            self.now(),
            self.now(),
            self.cache_key(account),
            || self.account() == account,
            |_, _| {
                if let Some(next) = switch_to {
                    self.switch(next);
                }
                credential(account, answer)
            },
        );
        let mut reply = self.describe(account, asked_at, result);
        reply.reached = reached;
        reply.answer = reply.reached.map(|_| answer);
        reply
    }

    /// The model's view of what the cache answered.
    fn describe(
        &self,
        asked: u64,
        asked_at_ms: u64,
        result: Result<Login, Unavailable>,
    ) -> AskReply {
        let base = AskReply {
            asked,
            signed_in: self.account(),
            asked_at_ms,
            ..AskReply::default()
        };
        match result {
            Ok(login) => AskReply {
                login: Some(login.account),
                valid_until_ms: Some(self.offset_ms(login.valid_until)),
                ..base
            },
            Err(unavailable) => AskReply {
                unavailable: Some(unavailable_reason(unavailable)),
                ..base
            },
        }
    }

    /// An instant as milliseconds after the trial opened.
    fn offset_ms(&self, at: Instant) -> u64 {
        at.saturating_duration_since(self.origin).as_millis() as u64
    }

    /// Whether the cache has a request under way.
    fn asking(&self) -> bool {
        self.login.asking()
    }

    /// Carries one action out and answers it.
    fn apply(&self, action: LoginAction) -> LoginReply {
        match action {
            LoginAction::Advance { ms } => {
                self.advance(ms);
                LoginReply::default()
            }
            LoginAction::Switch { account } => {
                self.switch(account);
                LoginReply::default()
            }
            LoginAction::Forget => {
                self.login.forget_at(self.now());
                LoginReply::default()
            }
            LoginAction::RetryNow => {
                self.login.retry_now();
                LoginReply::default()
            }
            LoginAction::Ask { account, answer } => LoginReply {
                asks: vec![self.ask(account, answer, None)],
            },
            LoginAction::AskAcrossSwitch {
                account,
                next,
                answer,
            } => LoginReply {
                asks: vec![self.ask(account, answer, Some(next))],
            },
        }
    }
}

/// The cache's word for why it offered no login.
fn unavailable_reason(unavailable: Unavailable) -> String {
    match unavailable {
        Unavailable::Api(error) => format!("api:{error:?}"),
        Unavailable::Expired => "expired".to_owned(),
        Unavailable::Waiting => "waiting".to_owned(),
    }
}

/// The login the API issues for `account`, under `answer`.
// qual:allow(dry, boilerplate) reason: "The API's four answers are one mapping from the model's action to its result; a table would separate an error from the answer it belongs to."
fn credential(account: u64, answer: Answer) -> Result<IrcCredential, Error> {
    match answer {
        Answer::Login => Ok(issued(account, Duration::from_millis(LOGIN_MS))),
        Answer::Expired => Ok(issued(account, Duration::ZERO)),
        Answer::Revoked => Err(Error::DeviceRevoked),
        Answer::Network => Err(Error::Network),
    }
}

/// A login for `account` lasting `valid_for` from the request.
fn issued(account: u64, valid_for: Duration) -> IrcCredential {
    IrcCredential {
        account: name(account).to_owned(),
        password: Secret::new("sirc1.fixture"),
        expires_at: chrono::DateTime::UNIX_EPOCH,
        valid_for,
    }
}

/// What the model remembers beyond what the cache shows.
#[derive(Clone, Debug, Default, Serialize)]
pub struct LoginState {
    /// Model milliseconds since the trial opened.
    pub now_ms: u64,
    /// The account signed in.
    pub account: u64,
    /// When the API was last reached, in model milliseconds.
    pub reached_at_ms: Option<u64>,
    /// When the last request failed, in model milliseconds.
    pub failed_at_ms: Option<u64>,
    /// Reload cleared the failure's wait since that request.
    pub retry_cleared: bool,
    /// A revocation must leave no login to offer until a fresh one is issued.
    pub revoked: bool,
}

/// The host that opens one cache per trial.
pub struct LoginHost;

impl Host for LoginHost {
    type App = LoginApp;
    type Action = LoginAction;
    type Reply = LoginReply;
    type Snap = LoginState;

    fn open(&self, ctx: &HostCtx) -> Result<LoginApp, Failure> {
        let endpoint = Endpoint::parse("ircs://irc.example.test:6697")
            .ok_or_else(|| Failure::assert("endpoint", "the fixture endpoint does not parse"))?;
        Ok(LoginApp {
            login: ServerLogin::new(&endpoint),
            origin: Instant::now(),
            clock_ms: Mutex::new(0),
            signed_in: Mutex::new(ADA),
            bug: ctx.bug.as_deref() == Some(BUG),
        })
    }

    fn act(
        &self,
        app: &mut LoginApp,
        action: LoginAction,
        _ctx: &HostCtx,
    ) -> Result<LoginReply, Failure> {
        Ok(app.apply(action))
    }

    /// A step with more than one action runs them at once, each on its own
    /// thread, so two asks for one server can overlap.
    fn round(
        &self,
        app: &mut LoginApp,
        actions: Vec<LoginAction>,
        _ctx: &HostCtx,
    ) -> Result<Vec<LoginReply>, Failure> {
        parallel_round(app, actions, |app, action| Ok(app.apply(action)))
    }

    fn observe(&self, app: &LoginApp, _ctx: &HostCtx) -> Option<LoginState> {
        Some(LoginState {
            now_ms: app.clock_ms(),
            account: app.account(),
            ..LoginState::default()
        })
    }
}

/// The model's test: the rules a shared login cache must keep.
pub struct LoginTest;

impl Test for LoginTest {
    type State = LoginState;
    type Action = LoginAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "server-login".to_owned(),
            description: Some(
                "The shared IRC server-login cache: one login per account, revocation and backoff"
                    .to_owned(),
            ),
            max_steps: Some(20),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["login".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("login", LoginHost)
    }

    fn state(&self) -> LoginState {
        LoginState {
            account: ADA,
            ..LoginState::default()
        }
    }

    fn choices(&self, w: &World<'_, LoginState>) -> Vec<Choice<LoginAction>> {
        choices_for(w.state.account)
    }

    fn act(&self, w: &mut World<'_, LoginState>, action: LoginAction) -> Result<(), Failure> {
        apply_to_state(w.state, action);
        w.send("login", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LoginState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let reply: LoginReply = serde_json::from_value(reply)
            .map_err(|error| Failure::assert("reply", format!("not a login reply: {error}")))?;
        let _: LoginAction = sent.decode()?;
        for ask in &reply.asks {
            check_answer(ask, w.state)?;
            take_answer(ask, w.state);
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, LoginState>) -> Result<(), Failure> {
        rule("asking-cleared", asking_problem(w.app::<LoginApp>("login")))
    }
}

/// The choices for an account, as the model's next step.
fn choices_for(account: u64) -> Vec<Choice<LoginAction>> {
    vec![
        Choice::exact(LoginAction::Advance { ms: 1_000 }).weight(2),
        Choice::exact(LoginAction::Advance { ms: 9_000 }).weight(2),
        Choice::exact(LoginAction::Advance { ms: 60_000 }),
        Choice::exact(LoginAction::Switch {
            account: other(account),
        }),
        Choice::exact(LoginAction::Ask {
            account,
            answer: Answer::Login,
        })
        .weight(3),
        Choice::exact(LoginAction::Ask {
            account,
            answer: Answer::Expired,
        }),
        Choice::exact(LoginAction::Ask {
            account,
            answer: Answer::Revoked,
        }),
        Choice::exact(LoginAction::Ask {
            account,
            answer: Answer::Network,
        }),
        Choice::exact(LoginAction::AskAcrossSwitch {
            account,
            next: other(account),
            answer: Answer::Login,
        }),
        Choice::exact(LoginAction::Forget),
        Choice::exact(LoginAction::RetryNow),
    ]
}

/// A request the cache never finished.
fn asking_problem(app: &LoginApp) -> Option<String> {
    app.asking()
        .then(|| "the cache still has a request under way once the step settled".to_owned())
}

/// Moves the model's own clock and account with the action. An ask's account
/// switch is learned from the answer, because the cache may keep a login and
/// never call the API that switches it.
fn apply_to_state(state: &mut LoginState, action: LoginAction) {
    match action {
        LoginAction::Advance { ms } => state.now_ms = state.now_ms.saturating_add(ms),
        LoginAction::Switch { account } => state.account = account,
        LoginAction::RetryNow => state.retry_cleared = true,
        LoginAction::Ask { .. } | LoginAction::AskAcrossSwitch { .. } | LoginAction::Forget => {}
    }
}

/// Every rule one answer must keep.
fn check_answer(ask: &AskReply, state: &mut LoginState) -> Result<(), Failure> {
    rule("login-unexpired", expired_problem(ask))?;
    rule("login-account", account_problem(ask))?;
    rule("superseded-login", superseded_problem(ask))?;
    rule("revocation-clears", revocation_problem(ask, state))?;
    rule("min-interval", spacing_problem(ask, state))?;
    rule("backoff", backoff_problem(ask, state))
}

/// Turns a described problem into the model's failure, so a check either
/// reads the app or decides, never both.
fn rule(name: &'static str, problem: Option<String>) -> Result<(), Failure> {
    problem.map_or(Ok(()), |problem| Err(Failure::assert(name, problem)))
}

/// Records what the answer changes in the model's view.
fn take_answer(ask: &AskReply, state: &mut LoginState) {
    state.account = ask.signed_in;
    state.now_ms = state.now_ms.max(ask.asked_at_ms);
    if ask.reached == Some(true) {
        state.reached_at_ms = Some(ask.asked_at_ms);
        state.retry_cleared = false;
    }
    if ask.answer == Some(Answer::Revoked) {
        state.revoked = true;
    }
    if ask.login.is_some() {
        state.revoked = false;
    }
    state.failed_at_ms = match ask.answer {
        Some(Answer::Login) | Some(Answer::Expired) | None => None,
        Some(Answer::Revoked | Answer::Network) => Some(ask.asked_at_ms),
    };
}

/// A login offered past its lifetime.
fn expired_problem(ask: &AskReply) -> Option<String> {
    let valid_until = ask.valid_until_ms?;
    (ask.asked_at_ms >= valid_until).then(|| format!("offered a login expired at {valid_until} ms"))
}

/// A login offered to an account it was not issued for.
fn account_problem(ask: &AskReply) -> Option<String> {
    let login = ask.login.as_deref()?;
    (login != name(ask.asked)).then(|| {
        format!(
            "offered {login} to the account asking as {}",
            name(ask.asked)
        )
    })
}

/// A login offered after the account that asked for it was superseded.
fn superseded_problem(ask: &AskReply) -> Option<String> {
    (ask.login.is_some() && ask.signed_in != ask.asked)
        .then(|| "a login asked for the previous account was offered after the switch".to_owned())
}

/// A login offered from before the device was revoked.
fn revocation_problem(ask: &AskReply, state: &LoginState) -> Option<String> {
    (state.revoked && ask.login.is_some() && ask.answer != Some(Answer::Login))
        .then(|| "a login was offered from before the device was revoked".to_owned())
}

/// A request sent within the minimum interval of the last one.
fn spacing_problem(ask: &AskReply, state: &LoginState) -> Option<String> {
    let last = state.reached_at_ms?;
    let asked = ask.reached?;
    (asked && ask.asked_at_ms < last.saturating_add(MIN_INTERVAL_MS)).then(|| {
        format!(
            "asked {} ms after the last request",
            ask.asked_at_ms.saturating_sub(last)
        )
    })
}

/// A request sent within the first backoff after a failure.
fn backoff_problem(ask: &AskReply, state: &LoginState) -> Option<String> {
    let failed = state.failed_at_ms?;
    let asked = ask.reached?;
    (asked && !state.retry_cleared && ask.asked_at_ms < failed.saturating_add(RETRY_FIRST_MS)).then(
        || {
            format!(
                "asked {} ms after a failure",
                ask.asked_at_ms.saturating_sub(failed)
            )
        },
    )
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(LoginTest)];
    if let Err(error) = serve_tests(tests) {
        eprintln!("server login host error: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(bug: Option<&str>) -> LoginApp {
        LoginHost
            .open(&HostCtx {
                seed: 1,
                bug: bug.map(str::to_owned),
                ..HostCtx::default()
            })
            .expect("the login fixture opens")
    }

    #[test]
    fn a_login_is_never_offered_to_another_account() {
        let app = open(None);
        let asked = app.ask(ADA, Answer::Login, None);
        assert_eq!(asked.login.as_deref(), Some("ada"));
        app.advance(MIN_INTERVAL_MS + 1);
        app.switch(BOB);
        let other_account = app.ask(BOB, Answer::Login, None);
        assert_eq!(other_account.login.as_deref(), Some("bob"));
    }

    #[test]
    fn the_planted_bug_offers_ada_s_login_to_bob() {
        let app = open(Some(BUG));
        let asked = app.ask(ADA, Answer::Login, None);
        assert_eq!(asked.login.as_deref(), Some("ada"));
        app.advance(MIN_INTERVAL_MS + 1);
        app.switch(BOB);
        let leaked = app.ask(BOB, Answer::Login, None);
        assert_eq!(leaked.login.as_deref(), Some("ada"));
        assert!(account_problem(&leaked).is_some());
    }

    #[test]
    fn a_revocation_clears_the_kept_login() {
        let app = open(None);
        assert_eq!(
            app.ask(ADA, Answer::Login, None).login.as_deref(),
            Some("ada")
        );
        app.advance(LOGIN_MS - 60_000);
        let revoked = app.ask(ADA, Answer::Revoked, None);
        assert_eq!(revoked.answer, Some(Answer::Revoked));
        app.advance(MIN_INTERVAL_MS + 1);
        app.login.retry_now();
        let after = app.ask(ADA, Answer::Network, None);
        assert_eq!(after.login, None);
    }

    #[test]
    fn the_model_asks_one_host() {
        assert_eq!(LoginTest.hosts().names(), ["login"]);
    }
}
