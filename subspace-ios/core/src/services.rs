//! Device-authenticated calls for the Issues and Channels services.
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Instant,
};

use subspace_api_client::{Client, Error};
use subspace_client_route::{PrivateCa, Route};
use subspace_irc_core::{
    endpoint::Endpoint,
    managed::login::{Login, ServerLogin, Unavailable},
};

use crate::{Cancellation, DeviceKeySigner, PairingLink, SignerAdapter, run_blocking};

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
        | Error::OrganisationNeeded => ServiceError::Unknown,
    }
}

/// One paired identity; it never owns the pairing invite.
#[derive(uniffi::Object)]
pub struct IssuesClient {
    pub(crate) client: Arc<Client>,
    logins: Mutex<HashMap<(String, u16), Arc<ServerLogin>>>,
}

#[uniffi::export]
impl IssuesClient {
    #[uniffi::constructor]
    pub fn new(
        link: Arc<PairingLink>,
        signer: Box<dyn DeviceKeySigner>,
        certificate: String,
        audience: String,
    ) -> Result<Arc<Self>, ServiceError> {
        let ca = link
            .shared
            .ca_fingerprint()
            .map(PrivateCa::from_fingerprint)
            .transpose()
            .map_err(|_| ServiceError::Unknown)?;
        let client = Client::with_device(
            link.shared.api().as_str(),
            Arc::new(SignerAdapter(signer)),
            &certificate,
            &audience,
            Route::DirectVerified { ca },
        )
        .map_err(service_error)?;
        Ok(Arc::new(Self {
            client: Arc::new(client),
            logins: Mutex::new(HashMap::new()),
        }))
    }

    /// Requests one managed login for a fleet IRC endpoint.
    pub async fn irc_credential(
        &self,
        endpoint: String,
        cancellation: Arc<Cancellation>,
    ) -> Result<Arc<ManagedIrcCredential>, ServiceError> {
        let endpoint = Endpoint::parse(&endpoint)
            .filter(Endpoint::sendable)
            .ok_or(ServiceError::Unknown)?;
        let server = (endpoint.host.clone(), endpoint.port);
        let login = self
            .logins
            .lock()
            .map_err(|_| ServiceError::Unknown)?
            .entry(server)
            .or_insert_with(|| Arc::new(ServerLogin::new(&endpoint)))
            .clone();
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
                    Unavailable::Expired | Unavailable::Waiting => ServiceError::Unknown,
                }))
        })
        .await
        .map_err(|_| ServiceError::Unknown)?
    }
}

/// A password is exposed only explicitly for SASL, never by Debug or Display.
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
