//! Single-attempt pairing requests for a caller-owned device identity.
//!
//! No invite, token, response body or transport error is formatted or logged.

use serde::Deserialize;
use subspace_client_route::{PrivateCa, Route};
use subspace_framework::core::Secret;
use ureq::{Body, http::Response};
use url::Url;

use crate::{Error, device_token, native, route, transport};

const INVITE_UNUSABLE: &str = "urn:subspace:problem:pairing-invite-unusable";
const DEVICE_REVOKED: &str = "urn:subspace:problem:device-revoked";
const TOKEN_LIFETIME_SECONDS: u64 = 120;

/// Result of one request, with the API's Date header when it sent one.
pub struct Answer<T> {
    pub date: Option<String>,
    pub outcome: Outcome<T>,
}

pub enum Outcome<T> {
    Success(T),
    Refused { status: u16, invite_unusable: bool },
    Unknown(Error),
    DeviceRevoked,
}

pub struct Profile {
    pub audience: String,
}

/// A fixed API origin and trust policy; it owns no invite or private key.
// qual:api
pub struct PairingClient {
    base: Url,
    agent: ureq::Agent,
}

impl PairingClient {
    /// Build a direct client with system trust or the link's pinned root.
    pub fn direct(origin: &str, fingerprint: Option<&str>) -> Result<Self, Error> {
        Self::with_timeout(origin, fingerprint, transport::READ_TIMEOUT)
    }

    /// Every pairing request ends within `timeout`, so a server that accepts
    /// the connection and then stalls cannot hold a caller's slot for ever.
    fn with_timeout(
        origin: &str,
        fingerprint: Option<&str>,
        timeout: std::time::Duration,
    ) -> Result<Self, Error> {
        let base = native::api_base(origin)?;
        if base.scheme() != "https" {
            return Err(Error::InvalidRequest);
        }
        let ca = fingerprint
            .map(PrivateCa::from_fingerprint)
            .transpose()
            .map_err(|_| Error::InvalidRequest)?;
        let route = Route::DirectVerified { ca };
        let builder = ureq::Agent::config_builder()
            .timeout_global(Some(timeout))
            .timeout_recv_body(Some(timeout))
            .http_status_as_error(false)
            .max_redirects(0)
            .max_redirects_will_error(false);
        let agent = native::routed(builder, &route, false)?;
        Ok(Self { base, agent })
    }

    pub fn profile(&self) -> Answer<Profile> {
        let response = self
            .agent
            .get(self.url("pairing").as_str())
            .header("User-Agent", transport::USER_AGENT)
            .header("Accept", "application/json")
            .call();
        answer(response, false, parse_profile)
    }

    /// A lost or cancelled response does not prove that redemption failed.
    // qual:api
    pub fn redeem(&self, invite: &Secret, certificate: &str, label: &str) -> Answer<()> {
        let body = serde_json::json!({
            "invite": invite.expose(),
            "certificate": certificate,
            "label": label,
        });
        let response = self
            .agent
            .post(self.url("pairing/redeem").as_str())
            .header("User-Agent", transport::USER_AGENT)
            .header("Accept", "application/json")
            .header("Content-Type", "application/json")
            .send(body.to_string());
        answer(response, false, |_| Ok(()))
    }

    pub fn confirm(
        &self,
        signer: &dyn device_token::DeviceSigner,
        certificate: &str,
        audience: &str,
    ) -> Answer<crate::model::Me> {
        let token = match device_token::fingerprint_pem(certificate)
            .and_then(|fingerprint| device_token::token(signer, &fingerprint, audience))
        {
            Ok(token) => token,
            Err(error) => {
                return Answer {
                    date: None,
                    outcome: Outcome::Unknown(error),
                };
            }
        };
        let Ok(mut authorization) =
            format!("Bearer {}", token.expose()).parse::<ureq::http::HeaderValue>()
        else {
            return Answer {
                date: None,
                outcome: Outcome::Unknown(Error::SigningFailed),
            };
        };
        authorization.set_sensitive(true);
        let response = self
            .agent
            .get(self.url("me").as_str())
            .header("User-Agent", transport::USER_AGENT)
            .header("Accept", "application/json")
            .header("Authorization", authorization)
            .call();
        answer(response, true, transport::read_json)
    }

    fn url(&self, endpoint: &str) -> Url {
        let mut url = self.base.clone();
        url.set_path(&format!("/api/v1/{endpoint}"));
        url
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Probe {
    enabled: bool,
    invite_version: String,
    redeem_path: String,
    device_token: Option<TokenProfile>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TokenProfile {
    #[serde(rename = "type")]
    kind: String,
    issuer: String,
    audience: String,
    algorithms: Vec<String>,
    max_lifetime_seconds: u64,
}

fn parse_profile(response: Response<Body>) -> Result<Profile, Error> {
    let probe: Probe = transport::read_json(response)?;
    let Some(token) = probe.device_token else {
        return Err(Error::InvalidResponse);
    };
    if !probe.enabled
        || probe.invite_version != "spair1"
        || probe.redeem_path != "/api/v1/pairing/redeem"
        || token.kind != "subspace-device+jwt"
        || token.issuer != "subspace-device"
        || !token
            .algorithms
            .iter()
            .any(|algorithm| algorithm == "ES256")
        || token.max_lifetime_seconds < TOKEN_LIFETIME_SECONDS
        || token.audience.is_empty()
    {
        return Err(Error::InvalidResponse);
    }
    Ok(Profile {
        audience: token.audience,
    })
}

fn answer<T>(
    response: Result<Response<Body>, ureq::Error>,
    signed: bool,
    success: impl FnOnce(Response<Body>) -> Result<T, Error>,
) -> Answer<T> {
    let response = match response {
        Ok(response) => response,
        Err(error) => {
            return Answer {
                date: None,
                outcome: Outcome::Unknown(route::blocking_failure(&error)),
            };
        }
    };
    let date = response
        .headers()
        .get("date")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let status = response.status();
    let outcome = if transport::is_access_challenge(&response) {
        Outcome::Unknown(Error::SignInNeeded)
    } else if status.is_success() {
        match success(response) {
            Ok(value) => Outcome::Success(value),
            Err(error) => Outcome::Unknown(error),
        }
    } else if status.is_client_error()
        && status != ureq::http::StatusCode::REQUEST_TIMEOUT
        && status != ureq::http::StatusCode::TOO_MANY_REQUESTS
    {
        let problem: Option<Problem> = transport::read_json(response).ok();
        let kind = problem.as_ref().map(|problem| problem.kind.as_str());
        if signed && status == ureq::http::StatusCode::UNAUTHORIZED && kind == Some(DEVICE_REVOKED)
        {
            Outcome::DeviceRevoked
        } else {
            Outcome::Refused {
                status: status.as_u16(),
                invite_unusable: status == ureq::http::StatusCode::UNAUTHORIZED
                    && kind == Some(INVITE_UNUSABLE),
            }
        }
    } else {
        Outcome::Unknown(Error::UnexpectedStatus(status.as_u16()))
    };
    Answer { date, outcome }
}

#[derive(Deserialize)]
struct Problem {
    #[serde(rename = "type")]
    kind: String,
}

#[cfg(test)]
mod tests;
