use serde::Deserialize;
use subspace_framework::core::Secret;
use url::Url;

use crate::{Backend, Error};

const MAX_INVITE_LIFETIME_SECONDS: u64 = 300;
const ENCODED_CODE_LENGTH: usize = 43;

#[derive(Deserialize)]
pub struct OpenCodePairingOffer {
    officers: Vec<OpenCodePairingShip>,
    pub preferred: Option<CrewPreference>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewPreference {
    pub officer_id: String,
    pub crew_id: String,
}

#[derive(Deserialize, Eq, PartialEq)]
pub struct OpenCodePairingShip {
    #[serde(default)]
    pub id: String,
    #[serde(default, rename = "crewIds")]
    pub crew_ids: Vec<String>,
    pub name: String,
    pub origin: String,
    #[serde(default)]
    pub crew: Vec<String>,
}

impl OpenCodePairingOffer {
    pub fn ships(self) -> Vec<OpenCodePairingShip> {
        self.officers
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Invite {
    code: Secret,
    expires_in: u64,
}

impl Invite {
    pub(super) fn into_link(self, mut url: Url) -> Result<Secret, Error> {
        let code = self.checked_code()?;
        url.set_fragment(Some(code.expose()));
        Ok(Secret::new(url.to_string()))
    }

    fn checked_code(self) -> Result<Secret, Error> {
        let code = self.code.expose();
        if !(1..=MAX_INVITE_LIFETIME_SECONDS).contains(&self.expires_in)
            || code.len() != ENCODED_CODE_LENGTH
            || !code.bytes().all(is_base64url)
        {
            return Err(Error::InvalidResponse);
        }
        Ok(self.code)
    }
}

fn is_base64url(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')
}

pub(super) fn validate_request(backend: Backend, base: &Url, fleet: &str) -> Result<(), Error> {
    if backend != Backend::Subspace || base.scheme() != "https" {
        return Err(Error::NotFound);
    }
    uuid::Uuid::parse_str(fleet).map_err(|_| Error::InvalidRequest)?;
    Ok(())
}
