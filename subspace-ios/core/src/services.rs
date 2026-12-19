//! Device-authenticated calls for the Issues and Channels services.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Instant,
};

use subspace_api_client::{Client, Error, model};
use subspace_client_route::{PrivateCa, Route};
use subspace_irc_core::{
    endpoint::Endpoint,
    managed::{
        ids::network_id,
        login::{Login, ServerLogin, Unavailable},
        plan,
    },
};

use crate::{Cancellation, DeviceKeySigner, SignerAdapter, run_blocking};

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum ServiceError {
    #[error("The service is unreachable")]
    Offline,
    #[error("The device has been revoked")]
    DeviceRevoked,
    #[error("Access was denied")]
    AccessDenied,
    #[error("The requested item was not found")]
    NotFound,
    #[error("The private root was not presented")]
    MissingRoot,
    #[error("The private root does not match")]
    RootMismatch,
    #[error("The request could not be completed")]
    Unknown,
    #[error("Too soon to ask again; try later")]
    RetryLater,
}

pub(crate) fn service_error(error: Error) -> ServiceError {
    match error {
        Error::Network | Error::ProxyRefused => ServiceError::Offline,
        Error::DeviceRevoked => ServiceError::DeviceRevoked,
        Error::Forbidden => ServiceError::AccessDenied,
        Error::NotFound => ServiceError::NotFound,
        Error::MissingRoot => ServiceError::MissingRoot,
        Error::RootMismatch => ServiceError::RootMismatch,
        Error::SignInNeeded
        | Error::InvalidResponse
        | Error::InvalidRequest
        | Error::UnexpectedStatus(_)
        | Error::SigningFailed
        | Error::OrganisationNeeded
        | Error::Unsupported => ServiceError::Unknown,
    }
}

/// Why a confirmed identity could not be set up. Nothing from the pairing invite is kept.
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum IssuesSetupError {
    #[error("The API address is not a valid origin")]
    InvalidOrigin,
    #[error("The API address must use HTTPS")]
    InsecureOrigin,
    #[error("The private root fingerprint is not valid")]
    InvalidFingerprint,
    #[error("The device client could not be created")]
    ClientRejected,
}

/// Accepts only an HTTPS origin with no path, query, fragment or credentials.
pub(crate) fn api_origin(origin: &str) -> Result<String, IssuesSetupError> {
    let url = url::Url::parse(origin).map_err(|_| IssuesSetupError::InvalidOrigin)?;
    if url.scheme() == "http" {
        return Err(IssuesSetupError::InsecureOrigin);
    }
    if url.scheme() != "https"
        || url.host().is_none()
        || !matches!(url.path(), "" | "/")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(IssuesSetupError::InvalidOrigin);
    }
    Ok(url.origin().ascii_serialization())
}

/// Lightweight cached group descriptors so pagination (`issue_page`) reuses
/// the group selector returned by `list_issues` without refetching all groups.
pub(crate) type GroupDescriptorCache =
    Arc<Mutex<HashMap<(Option<String>, String), model::IssueGroup>>>;

/// One paired identity; it never owns the pairing invite.
#[derive(uniffi::Object)]
pub struct IssuesClient {
    pub(crate) client: Arc<Client>,
    pub(crate) cached_groups: GroupDescriptorCache,
    logins: Mutex<HashMap<(String, u16), Arc<ServerLogin>>>,
}

#[uniffi::export]
impl IssuesClient {
    #[uniffi::constructor]
    pub fn new(
        origin: String,
        ca_fingerprint: Option<String>,
        signer: Box<dyn DeviceKeySigner>,
        certificate: String,
        audience: String,
    ) -> Result<Arc<Self>, IssuesSetupError> {
        let origin = api_origin(&origin)?;
        let ca = ca_fingerprint
            .map(|fingerprint| PrivateCa::from_fingerprint(&fingerprint))
            .transpose()
            .map_err(|_| IssuesSetupError::InvalidFingerprint)?;
        let client = Client::with_device(
            &origin,
            Arc::new(SignerAdapter(signer)),
            &certificate,
            &audience,
            Route::DirectVerified { ca },
        )
        .map_err(|_| IssuesSetupError::ClientRejected)?;
        Ok(Arc::new(Self {
            client: Arc::new(client),
            cached_groups: Arc::new(Mutex::new(HashMap::new())),
            logins: Mutex::new(HashMap::new()),
        }))
    }

    /// Requests one managed login for a fleet IRC endpoint.
    pub async fn irc_credential(
        &self,
        endpoint: String,
        cancellation: Arc<Cancellation>,
    ) -> Result<Arc<ManagedIrcCredential>, ServiceError> {
        let login = self
            .server_login(&endpoint, true)?
            .ok_or(ServiceError::Unknown)?;
        let client = Arc::clone(&self.client);
        run_blocking(cancellation, move || {
            Ok(login
                .login(&client)
                .and_then(|login| {
                    if login.valid_until <= Instant::now() {
                        return Err(Unavailable::Expired);
                    }
                    Ok(Arc::new(ManagedIrcCredential { login }))
                })
                .map_err(|error| match error {
                    Unavailable::Api(error) => service_error(error),
                    Unavailable::Waiting => ServiceError::RetryLater,
                    Unavailable::Expired => ServiceError::Unknown,
                }))
        })
        .await
        .map_err(|_| ServiceError::Unknown)?
    }

    /// The IRC servers the member's fleets use, found as Desktop finds its
    /// account networks. `member_id` is the API's user ID, so each server's
    /// `network_id` matches Desktop's for the same member.
    pub async fn irc_servers(
        &self,
        member_id: String,
        cancellation: Arc<Cancellation>,
    ) -> Result<Vec<CoreIrcServer>, ServiceError> {
        let client = Arc::clone(&self.client);
        run_blocking(cancellation, move || {
            Ok(client
                .member_initiatives()
                .map(|initiatives| {
                    plan::servers(&initiatives)
                        .into_iter()
                        .map(|server| CoreIrcServer {
                            network_id: network_id(&member_id, &server.endpoint).0,
                            name: server.name(),
                            endpoint: server.endpoint.label(),
                            host: server.endpoint.host.clone(),
                            port: server.endpoint.port,
                            tls: server.endpoint.tls,
                        })
                        .collect()
                })
                .map_err(service_error))
        })
        .await
        .map_err(|_| ServiceError::Unknown)?
    }

    /// Drops the cached managed login for `endpoint`, for when SASL rejected it.
    pub fn forget_irc_login(&self, endpoint: String) -> Result<(), ServiceError> {
        if let Some(login) = self.server_login(&endpoint, false)? {
            login.forget();
        }
        Ok(())
    }

    /// Lets the next `irc_credential` ask the server now, without waiting out the back-off.
    pub fn retry_irc_login(&self, endpoint: String) -> Result<(), ServiceError> {
        if let Some(login) = self.server_login(&endpoint, false)? {
            login.retry_now();
        }
        Ok(())
    }
}

impl IssuesClient {
    fn server_login(
        &self,
        endpoint: &str,
        create: bool,
    ) -> Result<Option<Arc<ServerLogin>>, ServiceError> {
        let endpoint = Endpoint::parse(endpoint)
            .filter(Endpoint::sendable)
            .ok_or(ServiceError::Unknown)?;
        let server = (endpoint.host.clone(), endpoint.port);
        let mut logins = self.logins.lock().map_err(|_| ServiceError::Unknown)?;
        if !create {
            return Ok(logins.get(&server).cloned());
        }
        Ok(Some(
            logins
                .entry(server)
                .or_insert_with(|| Arc::new(ServerLogin::new(&endpoint)))
                .clone(),
        ))
    }
}

/// One IRC server of the member's fleets. Only a TLS or loopback server is
/// listed, so a sign-in is never sent in the clear to another host.
#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct CoreIrcServer {
    /// Desktop's account network ID for this member and server.
    pub network_id: String,
    /// The names of the fleets on it, else its host.
    pub name: String,
    /// The server as `irc_credential`, `forget_irc_login` and
    /// `retry_irc_login` take it.
    pub endpoint: String,
    pub host: String,
    pub port: u16,
    pub tls: bool,
}

/// An opaque login with no `Debug`; its password is reachable only through `password()`.
#[derive(uniffi::Object)]
pub struct ManagedIrcCredential {
    login: Login,
}

#[uniffi::export]
impl ManagedIrcCredential {
    pub fn username(&self) -> String {
        self.login.account.clone()
    }
    pub fn password(&self) -> String {
        self.login.password.expose().to_owned()
    }
    pub fn valid_for_seconds(&self) -> u64 {
        self.login
            .valid_until
            .saturating_duration_since(Instant::now())
            .as_secs()
    }
}

#[cfg(test)]
mod tests;
