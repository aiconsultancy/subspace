//! Signing identity and single-request credentials for a paired workstation.
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rcgen::{CertificateParams, KeyPair, PKCS_ED25519};
use ring::digest::{SHA256, digest};
use ring::signature::Ed25519KeyPair;
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, pem::PemObject as _};
use serde::{Deserialize, Serialize};
use serde_json::json;
use subspace_api_client::Error;
use subspace_framework::core::Secret;

#[derive(Serialize, Deserialize)]
pub(super) struct Device {
    key_pem: String,
    pub(super) certificate: String,
}

pub(super) struct Signer {
    key: Ed25519KeyPair,
    fingerprint: String,
    audience: String,
}

impl Device {
    pub(super) fn generate() -> Result<Self, String> {
        let key =
            KeyPair::generate_for(&PKCS_ED25519).map_err(|_| "Could not generate a device key.")?;
        let certificate = CertificateParams::default()
            .self_signed(&key)
            .map_err(|_| "Could not create a device certificate.")?;
        Ok(Self {
            key_pem: key.serialize_pem(),
            certificate: certificate.pem(),
        })
    }

    pub(super) fn signer(&self, audience: String) -> Result<Signer, String> {
        let certificate = CertificateDer::from_pem_slice(self.certificate.as_bytes())
            .map_err(|_| "The saved device certificate is invalid.")?;
        let key = PrivatePkcs8KeyDer::from_pem_slice(self.key_pem.as_bytes())
            .ok()
            .and_then(|key| Ed25519KeyPair::from_pkcs8_maybe_unchecked(key.secret_pkcs8_der()).ok())
            .ok_or("The saved device key is invalid.")?;
        let fingerprint = digest(&SHA256, certificate.as_ref())
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        Ok(Signer {
            key,
            fingerprint,
            audience,
        })
    }
}

impl Signer {
    pub(super) fn token(&self) -> Result<Secret, Error> {
        let iat = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::InvalidRequest)?
            .as_secs();
        let header = URL_SAFE_NO_PAD.encode(
            json!({
                "alg": "EdDSA", "typ": "subspace-device+jwt", "kid": self.fingerprint,
            })
            .to_string(),
        );
        let claims = URL_SAFE_NO_PAD.encode(
            json!({
                "iss": "subspace-device", "sub": self.fingerprint, "aud": self.audience,
                "iat": iat, "exp": iat + 120, "jti": uuid::Uuid::new_v4(),
            })
            .to_string(),
        );
        let message = format!("{header}.{claims}");
        let signature = URL_SAFE_NO_PAD.encode(self.key.sign(message.as_bytes()));
        Ok(Secret::new(format!("{message}.{signature}")))
    }
}
