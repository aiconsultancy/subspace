//! Device certificates and single-use request tokens.
//!
//! The signer owns the private key. P-256 signatures use the 64-byte JWS
//! representation; certificate signatures are converted to ASN.1 DER here.

use std::cell::Cell;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use rcgen::{CertificateParams, PublicKeyData, SignatureAlgorithm, SigningKey};
use serde::Serialize;
use sha2::{Digest, Sha256};
use subspace_framework::core::Secret;

use crate::Error;

const SIGNATURE_BYTES: usize = 64;
const ED25519_PUBLIC_KEY_BYTES: usize = 32;
const P256_PUBLIC_KEY_BYTES: usize = 65;
const UNCOMPRESSED_POINT: u8 = 4;
const SERIAL_BYTES: usize = 20;
const POSITIVE_SERIAL_MASK: u8 = 0x7f;
const TOKEN_LIFETIME_SECONDS: u64 = 120;

/// A key held by the caller. Neither method returns private key material.
///
/// Public keys are the raw 32-byte Ed25519 key or the 65-byte uncompressed
/// SEC1 P-256 point, beginning with `0x04`.
/// Signatures are 64-byte Ed25519 or P-256 JWS (`r || s`) signatures.
pub trait DeviceSigner {
    fn algorithm(&self) -> Algorithm;
    fn public_key(&self) -> Result<Vec<u8>, Error>;
    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, Error>;
}

#[derive(Clone, Copy)]
pub enum Algorithm {
    Ed25519,
    P256,
}

impl Algorithm {
    fn jws(self) -> &'static str {
        match self {
            Self::Ed25519 => "EdDSA",
            Self::P256 => "ES256",
        }
    }

    fn certificate(self) -> &'static SignatureAlgorithm {
        match self {
            Self::Ed25519 => &rcgen::PKCS_ED25519,
            Self::P256 => &rcgen::PKCS_ECDSA_P256_SHA256,
        }
    }
}

struct CertificateSigner<'a> {
    signer: &'a dyn DeviceSigner,
    public_key: Vec<u8>,
    algorithm: Algorithm,
    error: Cell<Option<Error>>,
}

impl PublicKeyData for CertificateSigner<'_> {
    fn der_bytes(&self) -> &[u8] {
        &self.public_key
    }

    fn algorithm(&self) -> &'static SignatureAlgorithm {
        self.algorithm.certificate()
    }
}

impl SigningKey for CertificateSigner<'_> {
    fn sign(&self, message: &[u8]) -> Result<Vec<u8>, rcgen::Error> {
        let signature = self.signer.sign(message).map_err(|error| {
            self.error.set(Some(error));
            rcgen::Error::RemoteKeyError
        })?;
        match self.algorithm {
            Algorithm::Ed25519 if signature.len() == SIGNATURE_BYTES => Ok(signature),
            Algorithm::Ed25519 => Err(rcgen::Error::RemoteKeyError),
            Algorithm::P256 => p256::ecdsa::Signature::from_slice(&signature)
                .map(|signature| signature.to_der().as_bytes().to_vec())
                .map_err(|_| rcgen::Error::RemoteKeyError),
        }
    }
}

/// Generate a self-signed certificate for the caller's key.
pub fn certificate(signer: &dyn DeviceSigner) -> Result<String, Error> {
    let public_key = signer.public_key()?;
    let algorithm = signer.algorithm();
    let valid = match algorithm {
        Algorithm::Ed25519 => public_key.len() == ED25519_PUBLIC_KEY_BYTES,
        Algorithm::P256 => {
            public_key.len() == P256_PUBLIC_KEY_BYTES
                && public_key.first() == Some(&UNCOMPRESSED_POINT)
                && p256::PublicKey::from_sec1_bytes(&public_key).is_ok()
        }
    };
    if !valid {
        return Err(Error::InvalidRequest);
    }
    let hash = Sha256::digest(&public_key);
    let mut serial = hash[..SERIAL_BYTES].to_vec();
    serial[0] &= POSITIVE_SERIAL_MASK;
    let signer = CertificateSigner {
        signer,
        public_key,
        algorithm,
        error: Cell::new(None),
    };
    let mut params = CertificateParams::default();
    params.serial_number = Some(serial.into());
    let certificate = params
        .self_signed(&signer)
        .map_err(|_| signer.error.get().unwrap_or(Error::InvalidRequest))?;
    let (_, parsed) = x509_parser::parse_x509_certificate(certificate.der().as_ref())
        .map_err(|_| Error::SigningFailed)?;
    parsed
        .verify_signature(None)
        .map_err(|_| Error::SigningFailed)?;
    Ok(certificate.pem())
}

/// Fingerprint the DER certificate as required by the device-token profile.
pub fn fingerprint(certificate: &[u8]) -> String {
    Sha256::digest(certificate)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Fingerprint a PEM certificate for use in a device token.
pub fn fingerprint_pem(certificate: &str) -> Result<String, Error> {
    use rustls::pki_types::{CertificateDer, pem::PemObject as _};
    let der = CertificateDer::from_pem_slice(certificate.as_bytes())
        .map_err(|_| Error::InvalidRequest)?;
    Ok(fingerprint(der.as_ref()))
}

#[derive(Serialize)]
struct Header<'a> {
    alg: &'static str,
    typ: &'static str,
    kid: &'a str,
}

#[derive(Serialize)]
struct Claims<'a> {
    iss: &'static str,
    sub: &'a str,
    aud: &'a str,
    iat: u64,
    exp: u64,
    jti: uuid::Uuid,
}

/// Produce a fresh token for a single request.
pub fn token(
    signer: &dyn DeviceSigner,
    fingerprint: &str,
    audience: &str,
) -> Result<Secret, Error> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::InvalidRequest)?
        .as_secs();
    token_at(signer, fingerprint, audience, (now, uuid::Uuid::new_v4()))
}

/// Assemble a token from a caller-supplied timestamp and unique nonce.
fn token_at(
    signer: &dyn DeviceSigner,
    fingerprint: &str,
    audience: &str,
    (iat, jti): (u64, uuid::Uuid),
) -> Result<Secret, Error> {
    let exp = iat
        .checked_add(TOKEN_LIFETIME_SECONDS)
        .ok_or(Error::InvalidRequest)?;
    let header = Header {
        alg: signer.algorithm().jws(),
        typ: "subspace-device+jwt",
        kid: fingerprint,
    };
    let claims = Claims {
        iss: "subspace-device",
        sub: fingerprint,
        aud: audience,
        iat,
        exp,
        jti,
    };
    let header = serde_json::to_vec(&header).map_err(|_| Error::InvalidRequest)?;
    let claims = serde_json::to_vec(&claims).map_err(|_| Error::InvalidRequest)?;
    let message = format!(
        "{}.{}",
        URL_SAFE_NO_PAD.encode(header),
        URL_SAFE_NO_PAD.encode(claims)
    );
    let signature = checked_signature(signer.sign(message.as_bytes())?)?;
    Ok(Secret::new(format!(
        "{message}.{}",
        URL_SAFE_NO_PAD.encode(signature)
    )))
}

/// Deterministic token generation for other crates' test fixtures only.
// qual:test_helper
#[cfg(feature = "test-support")]
pub fn test_token_at(
    signer: &dyn DeviceSigner,
    fingerprint: &str,
    audience: &str,
    timestamp_nonce: (u64, uuid::Uuid),
) -> Result<Secret, Error> {
    token_at(signer, fingerprint, audience, timestamp_nonce)
}

fn checked_signature(signature: Vec<u8>) -> Result<Vec<u8>, Error> {
    if signature.len() != SIGNATURE_BYTES {
        return Err(Error::InvalidRequest);
    }
    Ok(signature)
}

#[cfg(test)]
mod tests {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use p256::ecdsa::{Signature, SigningKey, signature::Signer};
    use ring::signature::{Ed25519KeyPair, KeyPair as _};
    use rustls::pki_types::{CertificateDer, pem::PemObject as _};
    use x509_parser::prelude::parse_x509_certificate;

    use super::{Algorithm, DeviceSigner, certificate, token_at};
    use crate::Error;

    struct P256Key(SigningKey);
    struct Ed25519Key(Ed25519KeyPair);

    #[test]
    fn certificate_rejects_a_signer_that_returns_the_wrong_signature() {
        struct BrokenSigner(Ed25519KeyPair);
        impl DeviceSigner for BrokenSigner {
            fn algorithm(&self) -> Algorithm {
                Algorithm::Ed25519
            }
            fn public_key(&self) -> Result<Vec<u8>, Error> {
                Ok(self.0.public_key().as_ref().to_vec())
            }
            fn sign(&self, _: &[u8]) -> Result<Vec<u8>, Error> {
                Ok(self.0.sign(b"wrong message").as_ref().to_vec())
            }
        }
        let signer = BrokenSigner(Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap());
        assert!(certificate(&signer).is_err());
    }

    impl DeviceSigner for Ed25519Key {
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

    #[test]
    fn ed25519_certificate_is_self_signed_with_the_signers_public_key() {
        let signer = Ed25519Key(Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap());
        let pem = certificate(&signer).unwrap();
        let der = CertificateDer::from_pem_slice(pem.as_bytes()).unwrap();
        let (_, certificate) = parse_x509_certificate(der.as_ref()).unwrap();
        certificate.verify_signature(None).unwrap();
        assert_eq!(
            certificate.public_key().subject_public_key.data.as_ref(),
            signer.public_key().unwrap()
        );
    }

    #[test]
    fn certificate_preserves_signer_errors() {
        struct FailedKey;
        impl DeviceSigner for FailedKey {
            fn algorithm(&self) -> Algorithm {
                Algorithm::Ed25519
            }
            fn public_key(&self) -> Result<Vec<u8>, Error> {
                Ok(vec![7; 32])
            }
            fn sign(&self, _: &[u8]) -> Result<Vec<u8>, Error> {
                Err(Error::Network)
            }
        }
        assert_eq!(certificate(&FailedKey).err(), Some(Error::Network));
    }

    #[test]
    fn certificate_rejects_compressed_p256_keys() {
        struct CompressedKey(SigningKey);
        impl DeviceSigner for CompressedKey {
            fn algorithm(&self) -> Algorithm {
                Algorithm::P256
            }
            fn public_key(&self) -> Result<Vec<u8>, Error> {
                Ok(self
                    .0
                    .verifying_key()
                    .to_sec1_point(true)
                    .as_bytes()
                    .to_vec())
            }
            fn sign(&self, _: &[u8]) -> Result<Vec<u8>, Error> {
                unreachable!()
            }
        }
        let key = CompressedKey(SigningKey::from_slice(&[7; 32]).unwrap());
        assert_eq!(certificate(&key).err(), Some(Error::InvalidRequest));
    }

    impl DeviceSigner for P256Key {
        fn algorithm(&self) -> Algorithm {
            Algorithm::P256
        }
        fn public_key(&self) -> Result<Vec<u8>, Error> {
            Ok(self
                .0
                .verifying_key()
                .to_sec1_point(false)
                .as_bytes()
                .to_vec())
        }

        fn sign(&self, message: &[u8]) -> Result<Vec<u8>, Error> {
            let signature: Signature = self.0.sign(message);
            Ok(signature.to_bytes().to_vec())
        }
    }

    #[test]
    fn p256_certificate_and_token_use_the_same_external_key() {
        let signer = P256Key(SigningKey::from_slice(&[7; 32]).unwrap());
        let pem = certificate(&signer).unwrap();
        let der = CertificateDer::from_pem_slice(pem.as_bytes()).unwrap();
        let (_, certificate) = parse_x509_certificate(der.as_ref()).unwrap();
        certificate.verify_signature(None).unwrap();
        assert_eq!(
            certificate.public_key().subject_public_key.data.as_ref(),
            signer.public_key().unwrap()
        );
        let token = token_at(
            &signer,
            &super::fingerprint(der.as_ref()),
            "https://api.example.test",
            (1_700_000_000, uuid::Uuid::nil()),
        )
        .unwrap();
        let (message, signature) = token.expose().rsplit_once('.').unwrap();
        let signature = Signature::from_slice(&URL_SAFE_NO_PAD.decode(signature).unwrap()).unwrap();
        use p256::ecdsa::signature::Verifier;
        assert!(
            signer
                .0
                .verifying_key()
                .verify(message.as_bytes(), &signature)
                .is_ok()
        );
    }
}
