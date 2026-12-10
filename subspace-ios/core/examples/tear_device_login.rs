//! The managed IRC login cache, served with `tear_host::serve_tests`.
//!
//! The iOS `IssuesClient` keeps one `ServerLogin` per fleet endpoint and asks through a device
//! client. This host drives that real cache through a device client whose API is a fresh TLS
//! fixture per ask, answering with the reply the test chose: a valid credential, an already-expired
//! one, a transient 503, or a `device-revoked` problem. Actions ask for a login, forget the kept
//! one or let the next ask go now; a round may run actions at once.
//!
//! `--plant-bug` plants `keep-login-on-forget`: the host drops the consumer's `forget` call, so a
//! login the server refused stays in the cache and is offered again.

use std::sync::Arc;

use p256::ecdsa::{Signature, SigningKey, signature::Signer as _};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use subspace_api_client::Client;
use subspace_api_client::device_token::{self, Algorithm, DeviceSigner};
use subspace_client_route::{PrivateCa, Route};
use subspace_irc_core::endpoint::Endpoint;
use subspace_irc_core::managed::login::{ServerLogin, Unavailable};
use subspace_proxy_fixture::tls_destination_with_root;
use tear_host::{
    Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World, parallel_round, serve_tests,
};

const BUG: &str = "keep-login-on-forget";
const SERVER: &str = "ircs://irc.example.test:6697";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reply {
    Valid,
    Expired,
    Transient,
    Revoked,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LoginAction {
    Ask { reply: Reply },
    Forget,
    RetryNow,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LoginReply {
    Login {
        account: String,
        reached: Option<bool>,
    },
    Unavailable {
        reason: String,
        reached: Option<bool>,
    },
    Done,
}

/// The oracle. `kept` is None once a concurrent step may have raced a forget.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct LoginState {
    pub kept: Option<bool>,
    pub step: usize,
    pub actions: usize,
    pub step_reply: Option<Reply>,
    pub step_forgets: bool,
}

/// The device API the model asks. Its replies are fixed bytes, so a credential's lifetime (ten
/// minutes, capped by the reply's own dates) does not depend on the clock.
const AUDIENCE: &str = "https://api.example.test";

fn response(reply: Reply) -> &'static [u8] {
    match reply {
        Reply::Valid => concat!(
            "HTTP/1.1 200 OK\r\nDate: Thu, 10 Dec 2026 12:00:00 GMT\r\n",
            "Content-Type: application/json\r\nConnection: close\r\n\r\n",
            "{\"account\":\"ada\",\"password\":\"sirc1.tearfixture\",\"expiresAt\":\"2099-01-01T00:00:00Z\"}"
        )
        .as_bytes(),
        Reply::Expired => concat!(
            "HTTP/1.1 200 OK\r\nDate: Thu, 10 Dec 2026 12:00:00 GMT\r\n",
            "Content-Type: application/json\r\nConnection: close\r\n\r\n",
            "{\"account\":\"ada\",\"password\":\"sirc1.tearfixture\",\"expiresAt\":\"2000-01-01T00:00:00Z\"}"
        )
        .as_bytes(),
        Reply::Transient => concat!(
            "HTTP/1.1 503 Service Unavailable\r\nDate: Thu, 10 Dec 2026 12:00:00 GMT\r\n",
            "Connection: close\r\nContent-Length: 0\r\n\r\n"
        )
        .as_bytes(),
        Reply::Revoked => concat!(
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\n",
            "Connection: close\r\n\r\n",
            "{\"type\":\"urn:subspace:problem:device-revoked\"}"
        )
        .as_bytes(),
    }
}

/// The device key the iOS app signs with, from the test seed used by its service tests.
struct DeviceKey(SigningKey);

impl DeviceSigner for DeviceKey {
    fn algorithm(&self) -> Algorithm {
        Algorithm::P256
    }

    fn public_key(&self) -> Result<Vec<u8>, subspace_api_client::Error> {
        Ok(self
            .0
            .verifying_key()
            .to_sec1_point(false)
            .as_bytes()
            .to_vec())
    }

    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, subspace_api_client::Error> {
        let signature: Signature = self.0.sign(message);
        Ok(signature.to_bytes().to_vec())
    }
}

/// One trial's cache, its runtime for the TLS fixtures, and the endpoint it is for.
pub struct LoginApp {
    login: ServerLogin,
    runtime: tokio::runtime::Runtime,
    signer: Arc<dyn DeviceSigner + Send + Sync>,
    certificate: String,
    bug: bool,
}

impl LoginApp {
    fn run(&self, action: LoginAction) -> Result<LoginReply, Failure> {
        match action {
            LoginAction::Ask { reply } => self.ask(reply),
            LoginAction::Forget => {
                if !self.bug {
                    self.login.forget();
                }
                Ok(LoginReply::Done)
            }
            LoginAction::RetryNow => {
                self.login.retry_now();
                Ok(LoginReply::Done)
            }
        }
    }

    /// Asks through a device client whose API is a fresh fixture answering `reply`.
    fn ask(&self, reply: Reply) -> Result<LoginReply, Failure> {
        let server = self.runtime.block_on(tls_destination_with_root(
            "127.0.0.1",
            Some(response(reply)),
        ));
        let ca = PrivateCa::from_fingerprint(&server.ca_fingerprint).map_err(|_| {
            Failure::assert("fixture-ca", "the fixture's CA fingerprint is invalid")
        })?;
        let client = Client::with_device(
            &format!("https://{}", server.address),
            Arc::clone(&self.signer),
            &self.certificate,
            AUDIENCE,
            Route::DirectVerified { ca: Some(ca) },
        )
        .map_err(|e| Failure::assert("device-client", format!("{e:?}")))?;
        let (answer, reached) = self.login.ask(&client);
        Ok(match answer {
            Ok(login) => LoginReply::Login {
                account: login.account,
                reached,
            },
            Err(unavailable) => LoginReply::Unavailable {
                reason: reason(unavailable),
                reached,
            },
        })
    }
}

fn reason(unavailable: Unavailable) -> String {
    format!("{unavailable:?}")
}

struct LoginHost;

impl Host for LoginHost {
    type App = LoginApp;
    type Action = LoginAction;
    type Reply = LoginReply;
    type Snap = ();

    fn open(&self, ctx: &HostCtx) -> Result<LoginApp, Failure> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| Failure::assert("runtime", e.to_string()))?;
        let signing = SigningKey::from_slice(&[7; 32])
            .map_err(|e| Failure::assert("device-key", e.to_string()))?;
        let signer: Arc<dyn DeviceSigner + Send + Sync> = Arc::new(DeviceKey(signing));
        let certificate = device_token::certificate(signer.as_ref())
            .map_err(|e| Failure::assert("certificate", format!("{e:?}")))?;
        let endpoint = Endpoint::parse(SERVER)
            .ok_or_else(|| Failure::assert("endpoint", "the test endpoint does not parse"))?;
        Ok(LoginApp {
            login: ServerLogin::new(&endpoint),
            runtime,
            signer,
            certificate,
            bug: ctx.bug.as_deref() == Some(BUG),
        })
    }

    fn act(
        &self,
        app: &mut LoginApp,
        action: LoginAction,
        _ctx: &HostCtx,
    ) -> Result<LoginReply, Failure> {
        app.run(action)
    }

    fn round(
        &self,
        app: &mut LoginApp,
        actions: Vec<LoginAction>,
        _ctx: &HostCtx,
    ) -> Result<Vec<LoginReply>, Failure> {
        parallel_round(app, actions, |app: &LoginApp, action| app.run(action))
    }
}

struct LoginTest;

impl Test for LoginTest {
    type State = LoginState;
    type Action = LoginAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "device-login".to_owned(),
            description: Some(
                "the managed IRC login cache, asked, forgotten and retried in concurrent rounds"
                    .to_owned(),
            ),
            max_steps: Some(10),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["login".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("login", LoginHost)
    }

    fn state(&self) -> LoginState {
        LoginState::default()
    }

    fn choices(&self, _w: &World<'_, LoginState>) -> Vec<Choice<LoginAction>> {
        vec![
            Choice::exact(LoginAction::Ask {
                reply: Reply::Valid,
            })
            .weight(3),
            Choice::exact(LoginAction::Ask {
                reply: Reply::Expired,
            }),
            Choice::exact(LoginAction::Ask {
                reply: Reply::Transient,
            }),
            Choice::exact(LoginAction::Ask {
                reply: Reply::Revoked,
            }),
            Choice::exact(LoginAction::Forget).weight(2),
            Choice::exact(LoginAction::RetryNow),
        ]
    }

    fn act(&self, w: &mut World<'_, LoginState>, action: LoginAction) -> Result<(), Failure> {
        if w.state.step != w.step {
            w.state.step = w.step;
            w.state.actions = 0;
            w.state.step_reply = None;
            w.state.step_forgets = false;
        }
        w.state.actions += 1;
        let action = match action {
            LoginAction::Ask { reply } => {
                let reply = *w.state.step_reply.get_or_insert(reply);
                LoginAction::Ask { reply }
            }
            LoginAction::Forget => {
                w.state.step_forgets = true;
                LoginAction::Forget
            }
            other => other,
        };
        w.send("login", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, LoginState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let action = sent.decode::<LoginAction>()?;
        let reply: LoginReply = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid login reply: {e}")))?;
        if matches!(&reply, LoginReply::Unavailable { reason, .. } if reason.contains("sirc1.")) {
            return Err(Failure::assert(
                "no-password-in-error",
                "an error carried the password",
            ));
        }
        match (action, reply) {
            (LoginAction::Ask { reply: mode }, reply) => check_ask(w, mode, &reply),
            (LoginAction::Forget, _) => {
                w.state.kept = (w.state.actions == 1).then_some(false);
                Ok(())
            }
            (LoginAction::RetryNow, _) => Ok(()),
        }
    }
}

/// What an ask must answer. A request the server saw is judged by the reply the server sent.
/// An ask answered without a request (the kept login, or the back-off) is judged by what the cache
/// held. A concurrent step may race an ask against a forget, so it is judged only by the kind of
/// answer.
fn check_ask(
    w: &mut World<'_, LoginState>,
    mode: Reply,
    reply: &LoginReply,
) -> Result<(), Failure> {
    let concurrent = w.state.actions > 1;
    let kept = w.state.kept;
    match reply {
        LoginReply::Login { account, reached } => {
            if account != "ada" {
                return Err(Failure::assert(
                    "account",
                    format!("served account {account}"),
                ));
            }
            if reached.is_none() && !concurrent && kept == Some(false) {
                return Err(Failure::assert(
                    "forgotten-login-offered",
                    "a login was offered after it was forgotten",
                ));
            }
            if *reached == Some(true) && mode == Reply::Valid && !w.state.step_forgets {
                w.state.kept = Some(true);
            }
            Ok(())
        }
        LoginReply::Unavailable { reason, reached } => {
            if reached.is_none() {
                return match kept {
                    _ if concurrent => Ok(()),
                    Some(true) => Err(Failure::assert(
                        "kept-login-dropped",
                        format!("a kept login was refused with {reason}"),
                    )),
                    Some(false) if reason != "Waiting" => Err(Failure::assert(
                        "back-off",
                        format!("a forgotten login asked again with {reason}"),
                    )),
                    _ => Ok(()),
                };
            }
            match mode {
                Reply::Valid => Err(Failure::assert(
                    "valid-reply-refused",
                    format!("a valid credential was refused with {reason}"),
                )),
                Reply::Revoked => {
                    if reason != "Api(DeviceRevoked)" {
                        return Err(Failure::assert(
                            "revoke-reply",
                            format!("revoked device got {reason}"),
                        ));
                    }
                    if !w.state.step_forgets {
                        w.state.kept = Some(false);
                    }
                    Ok(())
                }
                Reply::Expired | Reply::Transient => Ok(()),
            }
        }
        LoginReply::Done => Ok(()),
    }
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(LoginTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("device login host error: {err}");
        std::process::exit(1);
    }
}
