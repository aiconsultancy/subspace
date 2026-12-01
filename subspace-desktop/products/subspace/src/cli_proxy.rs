//! Native authentication for the fleet's CLIProxyAPI management panel.
use subspace_api_client::{Client, Error, signed_in_generation};
use subspace_web_board::{
    NativeSession, SessionAccount, SessionCookie, SessionFailure, SessionGrant, SessionScope,
    fleet_sites::Service,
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

pub(crate) fn session_factory(service: Service) -> fn(&str, &str) -> Option<NativeSession> {
    if service == Service::OfficerCode {
        |fleet, panel| {
            paired_session(
                fleet,
                panel,
                "subspace_officer_code_session",
                "subspace-officer-code/sign-in-required",
                Client::officer_code_session,
            )
        }
    } else {
        |fleet, panel| {
            paired_session(
                fleet,
                panel,
                COOKIE,
                "subspace-management/sign-in-required",
                Client::management_session,
            )
        }
    }
}

fn paired_session(
    fleet: &str,
    panel: &str,
    cookie: &'static str,
    signal: &str,
    acquire: fn(&Client, uuid::Uuid) -> Result<subspace_api_client::ManagementSession, Error>,
) -> Option<NativeSession> {
    let fleet = uuid::Uuid::parse_str(fleet).ok()?;
    let panel = Url::parse(panel).ok()?;
    if !crate::identity::uses_pairing() || subspace_client_fleet::operator_proxy(&panel).is_none() {
        return None;
    }
    let scope = SessionScope::new(&format!("{}/", panel.origin().ascii_serialization())).ok()?;
    let scope = scope.with_signal(signal).ok()?;
    let start = panel.path().to_owned();
    Some(
        NativeSession::new(
            scope,
            |_| signed_in_generation().map(Account),
            move |_: &Account| {
                let (value, lifetime) = Client::new()
                    .and_then(|api| acquire(&api, fleet))
                    .map_err(session_failure)?
                    .into_cookie();
                Ok(SessionGrant::new(
                    SessionCookie::new(cookie, value),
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
            SessionFailure::action("This fleet does not offer a paired session for this service.")
        }
        _ => SessionFailure::temporary(
            "The fleet management session could not be opened. Try again.",
        ),
    }
}
