//! Native authentication for the fleet's CLIProxyAPI management panel.
use subspace_api_client::{Client, Error, signed_in_generation};
use subspace_web_board::{
    NativeSession, SessionAccount, SessionCookie, SessionFailure, SessionGrant, SessionScope,
};
use url::Url;

const COOKIE: &str = "subspace_management_session";

struct Account(u64);

impl SessionAccount for Account {
    fn generation(&self) -> u64 {
        self.0
    }

    fn is_current(&self) -> bool {
        signed_in_generation() == Some(self.0)
    }
}

pub(crate) fn management(fleet: &str, panel: &str) -> Option<NativeSession> {
    let fleet = uuid::Uuid::parse_str(fleet).ok()?;
    let panel = Url::parse(panel).ok()?;
    if !crate::identity::uses_pairing() || subspace_client_fleet::operator_proxy(&panel).is_none() {
        return None;
    }
    let scope = SessionScope::new(&format!("{}/", panel.origin().ascii_serialization())).ok()?;
    let scope = scope
        .with_signal("subspace-management/sign-in-required")
        .ok()?;
    let start = panel.path().to_owned();
    Some(
        NativeSession::new(
            scope,
            |_| signed_in_generation().map(Account),
            move |_: &Account| {
                let (value, lifetime) = Client::new()
                    .and_then(|api| api.management_session(fleet))
                    .map_err(session_failure)?
                    .into_cookie();
                Ok(SessionGrant::new(
                    SessionCookie::new(COOKIE, value),
                    lifetime,
                ))
            },
        )
        .with_start(move |_| Some(start.clone())),
    )
}

fn session_failure(error: Error) -> SessionFailure {
    match error {
        Error::Forbidden | Error::SignInNeeded => {
            SessionFailure::action("Sign in with a paired fleet administrator device.")
        }
        Error::NotFound => {
            SessionFailure::action("This fleet has no paired CLIProxyAPI management session.")
        }
        _ => SessionFailure::temporary(
            "The fleet management session could not be opened. Try again.",
        ),
    }
}
