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
    fn algorithm(&self) -> Algorithm {
        Algorithm::Ed25519
    }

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
            Ed25519KeyPair::from_pkcs8_maybe_unchecked(key.serialized_der())
                .map_err(|_| "Could not generate a device key.")?,
        );
        let certificate = device_token::certificate(&signing_key)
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
        device_token::token(&self.key, &self.fingerprint, &self.audience)
    }

    #[cfg(test)]
    fn token_at(&self, iat: u64, nonce: uuid::Uuid) -> Result<Secret, Error> {
        device_token::test_token_at(&self.key, &self.fingerprint, &self.audience, (iat, nonce))
    }
}

#[cfg(test)]
mod tests {
    use super::{DesktopKey, Signer};
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use ring::signature::Ed25519KeyPair;
    use rustls::pki_types::{CertificateDer, pem::PemObject as _};
    use subspace_api_client::device_token;

    #[test]
    fn desktop_token_has_a_stable_wire_format() {
        // Constants captured from the pre-extraction code at 85725f825.
        let key = DesktopKey(Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap());
        let pem = device_token::certificate(&key).unwrap();
        let der = CertificateDer::from_pem_slice(pem.as_bytes()).unwrap();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(der.as_ref()),
            "MIIBAzCBtqADAgECAhR-gSwS86tM5qxdtprDUvkGyxsR7zAFBgMrZXAwITEfMB0GA1UEAwwWcmNnZW4gc2VsZiBzaWduZWQgY2VydDAgFw03NTAxMDEwMDAwMDBaGA80MDk2MDEwMTAwMDAwMFowITEfMB0GA1UEAwwWcmNnZW4gc2VsZiBzaWduZWQgY2VydDAqMAUGAytlcAMhAOpKbGPinFIKvvVQexMuxfmVR3auvr57kkIe6mkURtIsMAUGAytlcANBAO8z73eI4xOKZf5v9cYzd4Cg8lSMbmRDvhuyewb2EvdcIZNiAVZQ1RGWj7PZ9Jmdy-CkFa6U7RU0j3KjPqfT_gk"
        );
        let fingerprint = device_token::fingerprint(der.as_ref());
        assert_eq!(
            fingerprint,
            "74c9c3b105d265af2480a50c66b7ce90fe05f726ccda6d0fd557b5bdbfb69185"
        );
        let signer = Signer {
            key,
            fingerprint,
            audience: "https://api.example.test".into(),
        };
        let token = signer
            .token_at(
                1_700_000_000,
                uuid::Uuid::parse_str("00112233-4455-4677-8899-aabbccddeeff").unwrap(),
            )
            .unwrap();
        assert_eq!(
            token.expose(),
            [
                "eyJhbGciOiJFZERTQSIsInR5cCI6InN1YnNwYWNlLWRldmljZStqd3QiLCJraWQiOiI3NGM5YzNiMTA1ZDI2NWFmMjQ4MGE1MGM2NmI3Y2U5MGZlMDVmNzI2Y2NkYTZkMGZkNTU3YjViZGJmYjY5MTg1In0",
                "eyJpc3MiOiJzdWJzcGFjZS1kZXZpY2UiLCJzdWIiOiI3NGM5YzNiMTA1ZDI2NWFmMjQ4MGE1MGM2NmI3Y2U5MGZlMDVmNzI2Y2NkYTZkMGZkNTU3YjViZGJmYjY5MTg1IiwiYXVkIjoiaHR0cHM6Ly9hcGkuZXhhbXBsZS50ZXN0IiwiaWF0IjoxNzAwMDAwMDAwLCJleHAiOjE3MDAwMDAxMjAsImp0aSI6IjAwMTEyMjMzLTQ0NTUtNDY3Ny04ODk5LWFhYmJjY2RkZWVmZiJ9",
                "l45JHttqBHDtsrziWwG_P5oEur0TvhxGJrf7QiLoQKPZvhEUST95dNhMpwRvcUUP68sbqZE8wniZwKKI8lhdBw",
            ].join(".")
        );
    }
}
