//! Signing identity and single-request credentials for a paired workstation.
use rcgen::{KeyPair, PKCS_ED25519};
use ring::signature::{Ed25519KeyPair, KeyPair as _};
use rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer, pem::PemObject as _};
use serde::{Deserialize, Serialize};
use subspace_api_client::Error;
use subspace_api_client::device_token::{self, Algorithm, DeviceSigner};
use subspace_framework::core::Secret;

#[derive(Serialize, Deserialize)]
pub(super) struct Device {
    key_pem: String,
    pub(super) certificate: String,
}

pub(super) struct Signer {
    key: DesktopKey,
    fingerprint: String,
    audience: String,
}

struct DesktopKey(Ed25519KeyPair);

impl DeviceSigner for DesktopKey {
    fn public_key(&self) -> Result<Vec<u8>, Error> {
        Ok(self.0.public_key().as_ref().to_vec())
    }

    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, Error> {
        Ok(self.0.sign(message).as_ref().to_vec())
    }
}

impl Device {
    pub(super) fn generate() -> Result<Self, String> {
        let key =
            KeyPair::generate_for(&PKCS_ED25519).map_err(|_| "Could not generate a device key.")?;
        let signing_key = DesktopKey(
            Ed25519KeyPair::from_pkcs8_maybe_unchecked(&key.serialize_der())
                .map_err(|_| "Could not generate a device key.")?,
        );
        let certificate = device_token::certificate(&signing_key, Algorithm::Ed25519)
            .map_err(|_| "Could not create a device certificate.")?;
        Ok(Self {
            key_pem: key.serialize_pem(),
            certificate,
        })
    }

    pub(super) fn signer(&self, audience: String) -> Result<Signer, String> {
        let certificate = CertificateDer::from_pem_slice(self.certificate.as_bytes())
            .map_err(|_| "The saved device certificate is invalid.")?;
        let key = PrivatePkcs8KeyDer::from_pem_slice(self.key_pem.as_bytes())
            .ok()
            .and_then(|key| Ed25519KeyPair::from_pkcs8_maybe_unchecked(key.secret_pkcs8_der()).ok())
            .ok_or("The saved device key is invalid.")?;
        let fingerprint = device_token::fingerprint(certificate.as_ref());
        Ok(Signer {
            key: DesktopKey(key),
            fingerprint,
            audience,
        })
    }
}

impl Signer {
    pub(super) fn token(&self) -> Result<Secret, Error> {
        device_token::token(
            &self.key,
            Algorithm::Ed25519,
            &self.fingerprint,
            &self.audience,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::{DesktopKey, Signer};
    use ring::signature::Ed25519KeyPair;
    use subspace_api_client::device_token::{self, Algorithm};

    #[test]
    fn desktop_token_has_a_stable_wire_format() {
        let signer = Signer {
            key: DesktopKey(Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap()),
            fingerprint: "0123456789abcdef".repeat(4),
            audience: "https://api.example.test".into(),
        };
        let token = device_token::token_at(
            &signer.key,
            Algorithm::Ed25519,
            &signer.fingerprint,
            &signer.audience,
            (
                1_700_000_000,
                uuid::Uuid::parse_str("00112233-4455-4677-8899-aabbccddeeff").unwrap(),
            ),
        )
        .unwrap();
        assert_eq!(
            token.expose(),
            [
                "eyJhbGciOiJFZERTQSIsInR5cCI6InN1YnNwYWNlLWRldmljZStqd3QiLCJraWQiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWYwMTIzNDU2Nzg5YWJjZGVmIn0",
                "eyJpc3MiOiJzdWJzcGFjZS1kZXZpY2UiLCJzdWIiOiIwMTIzNDU2Nzg5YWJjZGVmMDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWYwMTIzNDU2Nzg5YWJjZGVmIiwiYXVkIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS50ZXN0IiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjE3MDAwMDAxMjAsImp0aSI6IjAwMTEyMjMzLTQ0NTUtNDY3Ny04ODk5LWFhYmJjY2RkZWVmZiJ9",
                "kAg73lVQfdCxD23ivkW_EsNy-W34XQJpz5GrIsAvHnY3W5Er_139dWC4v-lMx5Nb7wCccDTgalbWenLyjigJBg",
            ].join(".")
        );
    }
}
