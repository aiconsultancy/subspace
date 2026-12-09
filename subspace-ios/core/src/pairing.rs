//! Task 09's single-attempt pairing calls. The caller owns retries and state.
use std::sync::Arc;

use subspace_api_client::{
    Error,
    device_pairing::{Answer, Outcome, PairingClient, Profile},
    model::Me,
};

use crate::{
    Cancellation, DeviceKeyError, DeviceKeySigner, PairingLink, PairingSecrets, SignerAdapter,
    run_blocking,
};

#[derive(uniffi::Enum)]
pub enum PairingFailure {
    Network,
    MissingRoot,
    RootMismatch,
    Signing,
    InvalidResponse,
    Http { status: u16 },
}

#[derive(uniffi::Enum)]
pub enum PairingOutcome {
    Profile {
        audience: String,
    },
    Redeemed,
    Confirmed {
        user_id: String,
        display_name: String,
    },
    Refused {
        status: u16,
    },
    InviteUnusable,
    DeviceRevoked,
    /// The link's origin or pinned root differs from the client's, so nothing was sent.
    LinkMismatch,
    Unknown {
        reason: PairingFailure,
    },
}

#[derive(uniffi::Record)]
pub struct PairingReply {
    pub date: Option<String>,
    pub outcome: PairingOutcome,
}

/// Holds only an API origin and trust policy, never the invite.
#[derive(uniffi::Object)]
pub struct PairingApi {
    client: Arc<PairingClient>,
    origin: String,
    ca: Option<String>,
}

#[uniffi::export]
impl PairingApi {
    #[uniffi::constructor]
    pub fn new(link: Arc<PairingLink>) -> Result<Arc<Self>, DeviceKeyError> {
        let client =
            PairingClient::direct(link.shared.api().as_str(), link.shared.ca_fingerprint())
                .map_err(|_| DeviceKeyError::Unavailable)?;
        Ok(Arc::new(Self {
            client: Arc::new(client),
            origin: link.shared.api().origin().ascii_serialization(),
            ca: link.shared.ca_fingerprint().map(str::to_owned),
        }))
    }

    /// Task 09: read the profile once. Swift must use the cancellation wrapper.
    pub async fn profile(
        &self,
        cancellation: Arc<Cancellation>,
    ) -> Result<PairingReply, DeviceKeyError> {
        let client = Arc::clone(&self.client);
        run_blocking(cancellation, move || Ok(profile_reply(client.profile()))).await
    }

    /// Task 09: redeem once. A cancelled or lost response may still have committed.
    pub async fn redeem(
        &self,
        secrets: Arc<PairingSecrets>,
        certificate: String,
        label: String,
        cancellation: Arc<Cancellation>,
    ) -> Result<PairingReply, DeviceKeyError> {
        let client = Arc::clone(&self.client);
        let same = self.origin == secrets.shared.api().origin().ascii_serialization()
            && self.ca.as_deref() == secrets.shared.ca_fingerprint();
        run_blocking(cancellation, move || {
            if !same {
                return Ok(PairingReply {
                    date: None,
                    outcome: PairingOutcome::LinkMismatch,
                });
            }
            Ok(redeem_reply(client.redeem(
                secrets.shared.invite(),
                &certificate,
                &label,
            )))
        })
        .await
    }

    /// Task 09: confirm once with a fresh device token. Swift must use the wrapper.
    pub async fn confirm(
        &self,
        signer: Box<dyn DeviceKeySigner>,
        certificate: String,
        audience: String,
        cancellation: Arc<Cancellation>,
    ) -> Result<PairingReply, DeviceKeyError> {
        let client = Arc::clone(&self.client);
        run_blocking(cancellation, move || {
            Ok(confirm_reply(client.confirm(
                &SignerAdapter(signer),
                &certificate,
                &audience,
            )))
        })
        .await
    }
}

fn profile_reply(answer: Answer<Profile>) -> PairingReply {
    convert(answer, |profile| PairingOutcome::Profile {
        audience: profile.audience,
    })
}

fn redeem_reply(answer: Answer<()>) -> PairingReply {
    convert(answer, |()| PairingOutcome::Redeemed)
}

fn confirm_reply(answer: Answer<Me>) -> PairingReply {
    convert(answer, |me| PairingOutcome::Confirmed {
        user_id: me.user_id,
        display_name: me.display_name,
    })
}

fn convert<T>(answer: Answer<T>, success: impl FnOnce(T) -> PairingOutcome) -> PairingReply {
    let outcome = match answer.outcome {
        Outcome::Success(value) => success(value),
        Outcome::Refused {
            invite_unusable: true,
            ..
        } => PairingOutcome::InviteUnusable,
        Outcome::Refused {
            status,
            invite_unusable: false,
        } => PairingOutcome::Refused { status },
        Outcome::DeviceRevoked => PairingOutcome::DeviceRevoked,
        Outcome::Unknown(error) => PairingOutcome::Unknown {
            reason: failure(error),
        },
    };
    PairingReply {
        date: answer.date,
        outcome,
    }
}

fn failure(error: Error) -> PairingFailure {
    match error {
        Error::MissingRoot => PairingFailure::MissingRoot,
        Error::RootMismatch => PairingFailure::RootMismatch,
        Error::SigningFailed => PairingFailure::Signing,
        Error::UnexpectedStatus(status) => PairingFailure::Http { status },
        Error::Network | Error::ProxyRefused => PairingFailure::Network,
        Error::SignInNeeded
        | Error::DeviceRevoked
        | Error::Forbidden
        | Error::NotFound
        | Error::InvalidResponse
        | Error::InvalidRequest
        | Error::OrganisationNeeded => PairingFailure::InvalidResponse,
    }
}

#[cfg(test)]
mod tests {
    use super::{PairingApi, PairingOutcome};
    use crate::{Cancellation, parse_pairing_link};

    fn valid_link(name: &str) -> String {
        let vectors: serde_json::Value = serde_json::from_str(include_str!(
            "../../../subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json"
        ))
        .unwrap();
        vectors["valid"]
            .as_array()
            .unwrap()
            .iter()
            .find(|case| case["name"] == name)
            .unwrap()["link"]
            .as_str()
            .unwrap()
            .to_owned()
    }

    #[tokio::test]
    async fn redeem_with_another_links_secrets_is_a_link_mismatch() {
        let api = PairingApi::new(parse_pairing_link(valid_link("minimal")).unwrap()).unwrap();
        let other = parse_pairing_link(valid_link("IPv6 literal with a port")).unwrap();
        let reply = api
            .redeem(
                other.secrets(),
                "certificate".to_owned(),
                "Phone".to_owned(),
                Cancellation::new(),
            )
            .await
            .unwrap();
        assert!(reply.date.is_none());
        assert!(matches!(reply.outcome, PairingOutcome::LinkMismatch));
    }

    #[test]
    fn transport_errors_map_to_the_failure_the_app_shows() {
        use subspace_api_client::Error;

        use super::{PairingFailure, failure};

        assert!(matches!(
            failure(Error::MissingRoot),
            PairingFailure::MissingRoot
        ));
        assert!(matches!(
            failure(Error::RootMismatch),
            PairingFailure::RootMismatch
        ));
        assert!(matches!(
            failure(Error::SigningFailed),
            PairingFailure::Signing
        ));
        assert!(matches!(
            failure(Error::UnexpectedStatus(503)),
            PairingFailure::Http { status: 503 }
        ));
        for error in [Error::Network, Error::ProxyRefused] {
            assert!(matches!(failure(error), PairingFailure::Network));
        }
        for error in [
            Error::SignInNeeded,
            Error::Forbidden,
            Error::NotFound,
            Error::InvalidResponse,
            Error::InvalidRequest,
            Error::OrganisationNeeded,
        ] {
            assert!(matches!(failure(error), PairingFailure::InvalidResponse));
        }
    }

    #[test]
    fn answers_convert_to_outcomes_and_keep_the_date() {
        use subspace_api_client::device_pairing::{Answer, Outcome};

        use super::{PairingFailure, convert};

        let dated = |outcome| Answer {
            date: Some("Sat, 10 Oct 2026 10:00:00 GMT".to_owned()),
            outcome,
        };
        let reply = convert(dated(Outcome::Success(())), |()| PairingOutcome::Redeemed);
        assert!(matches!(reply.outcome, PairingOutcome::Redeemed));
        assert_eq!(reply.date.as_deref(), Some("Sat, 10 Oct 2026 10:00:00 GMT"));

        let unusable = convert(
            dated(Outcome::Refused {
                status: 401,
                invite_unusable: true,
            }),
            |()| PairingOutcome::Redeemed,
        );
        assert!(matches!(unusable.outcome, PairingOutcome::InviteUnusable));
        let refused = convert(
            dated(Outcome::Refused {
                status: 409,
                invite_unusable: false,
            }),
            |()| PairingOutcome::Redeemed,
        );
        assert!(matches!(
            refused.outcome,
            PairingOutcome::Refused { status: 409 }
        ));
        let revoked = convert(dated(Outcome::DeviceRevoked), |()| PairingOutcome::Redeemed);
        assert!(matches!(revoked.outcome, PairingOutcome::DeviceRevoked));
        let unknown = convert(
            dated(Outcome::Unknown(subspace_api_client::Error::Network)),
            |()| PairingOutcome::Redeemed,
        );
        assert!(matches!(
            unknown.outcome,
            PairingOutcome::Unknown {
                reason: PairingFailure::Network
            }
        ));
        assert_eq!(
            unknown.date.as_deref(),
            Some("Sat, 10 Oct 2026 10:00:00 GMT")
        );
    }
}
