//! SASL PLAIN logins that the app issues for each dial, as Desktop's managed
//! networks do: the password never enters a network's configuration, a
//! refused login leaves the server before registration, and the next dial
//! asks the provider again.

use std::sync::{Arc, Mutex};

use subspace_client_irc::{CredentialSource, IssuedLogin, IssuedPassword};

use super::{valid_key, valid_name};

/// The reason shown while no provider is set. Holds no secret.
const NO_PROVIDER: &str = "No IRC sign-in is available yet";
/// The reason shown when the provider cannot issue a login. Holds no secret.
const UNAVAILABLE: &str = "The IRC sign-in could not be fetched";
/// The reason shown when the provider issues a login IRC cannot carry.
const INVALID: &str = "The IRC sign-in is not valid";

/// A SASL PLAIN login issued for one dial.
///
/// Never log or persist this record outside Keychain-backed storage.
#[derive(Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcIssuedLogin {
    /// The nickname to register with, or empty to keep the configured one.
    pub nickname: String,
    /// The SASL PLAIN username, such as `account@connection`.
    pub username: String,
    pub password: String,
}

impl std::fmt::Debug for IrcIssuedLogin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IrcIssuedLogin")
            .field("nickname", &self.nickname)
            .field("username", &self.username)
            .field("password", &"***")
            .finish()
    }
}

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum IrcCredentialError {
    #[error("IRC sign-in unavailable")]
    Unavailable,
}

impl From<uniffi::UnexpectedUniFFICallbackError> for IrcCredentialError {
    fn from(_: uniffi::UnexpectedUniFFICallbackError) -> Self {
        Self::Unavailable
    }
}

/// Issues the SASL PLAIN login for networks configured with `sasl: true`.
///
/// `issue_login` is called on a blocking thread before every dial and may
/// block; an error is retried with the connection's back-off. When a server
/// refuses an issued login, the connection leaves before registering,
/// `login_refused` is called and the network reports
/// [`super::IrcConnectionStatus::SignInRefused`]; the next dial asks for a
/// fresh login, so forget the refused one there. Neither callback runs on
/// the main thread.
#[uniffi::export(callback_interface)]
pub trait IrcCredentialProvider: Send + Sync {
    fn issue_login(&self, network_id: String) -> Result<IrcIssuedLogin, IrcCredentialError>;
    fn login_refused(&self, network_id: String);
}

/// The client's provider, shared with every network's credential source so
/// a later provider serves networks configured before it.
pub(super) type ProviderSlot = Arc<Mutex<Option<Arc<dyn IrcCredentialProvider>>>>;

/// The provider in `slot`, cloned out so no lock is held across a callback.
fn current(slot: &ProviderSlot) -> Option<Arc<dyn IrcCredentialProvider>> {
    slot.lock().ok().and_then(|provider| provider.clone())
}

/// The credential source for `network`. Sources compare by network, so
/// reconfiguring a network never restarts it for a new login.
pub(super) fn source(slot: &ProviderSlot, network: &str) -> CredentialSource {
    let (fetch_slot, refused_slot) = (Arc::clone(slot), Arc::clone(slot));
    let (fetch_id, refused_id) = (network.to_owned(), network.to_owned());
    CredentialSource::new(format!("ios-provider:{network}"), move || {
        let provider = current(&fetch_slot).ok_or_else(|| NO_PROVIDER.to_owned())?;
        let login = provider
            .issue_login(fetch_id.clone())
            .map_err(|_| UNAVAILABLE.to_owned())?;
        issued(login)
    })
    .on_refused(move || {
        if let Some(provider) = current(&refused_slot) {
            provider.login_refused(refused_id.clone());
        }
    })
}

pub(super) fn issued(login: IrcIssuedLogin) -> Result<IssuedLogin, String> {
    let IrcIssuedLogin {
        nickname,
        username,
        password,
    } = login;
    let nickname_ok = nickname.is_empty() || valid_name(&nickname);
    if !nickname_ok || !valid_key(&username) || password.is_empty() || password.contains('\0') {
        return Err(INVALID.to_owned());
    }
    Ok(IssuedLogin {
        nickname,
        username,
        password: IssuedPassword::new(password),
    })
}

/// Whether a retry's reason is the shared client's refusal of a login the
/// server had to accept: a SASL failure numeric, or registration without
/// one. Both are the shared client's fixed words, never the server's.
pub(super) fn is_refusal(error: &str) -> bool {
    error.starts_with("The server did not accept the sign-in (")
        || error == "The server registered the connection without accepting the sign-in"
}
