//! System trust on Apple platforms, evaluated without network fetches.
use std::sync::Arc;

use core_foundation::date::CFDate;
use rustls::{
    CertificateError, DigitallySignedStruct, Error, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use security_framework::{
    certificate::SecCertificate, policy::SecPolicy, secure_transport::SslProtocolSide,
    trust::SecTrust,
};
use security_framework_sys::base;

#[cfg(test)]
mod tests;

/// Seconds from the Unix epoch to Core Foundation's, 2001-01-01.
const APPLE_EPOCH_OFFSET_SECS: u64 = 978_307_200;

#[derive(Debug)]
pub(super) struct OfflineVerifier {
    extra_roots: Vec<SecCertificate>,
    provider: Arc<CryptoProvider>,
}

impl OfflineVerifier {
    pub(super) fn new(
        extra_roots: Vec<CertificateDer<'static>>,
        provider: Arc<CryptoProvider>,
    ) -> Result<Self, Error> {
        let extra_roots = extra_roots
            .iter()
            .map(|root| SecCertificate::from_der(root).map_err(|_| bad_encoding()))
            .collect::<Result<_, _>>()?;
        Ok(Self {
            extra_roots,
            provider,
        })
    }

    fn evaluate(
        &self,
        chain: &[SecCertificate],
        name: &str,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<(), Error> {
        let policy = SecPolicy::create_ssl(SslProtocolSide::SERVER, Some(name));
        let mut trust = SecTrust::create_with_certificates(chain, &[policy]).map_err(other)?;
        trust.set_network_fetch_allowed(false).map_err(other)?;
        let since_apple_epoch = now
            .as_secs()
            .checked_sub(APPLE_EPOCH_OFFSET_SECS)
            .ok_or(Error::FailedToGetCurrentTime)?;
        let date = CFDate::new(since_apple_epoch as f64);
        trust.set_trust_verify_date(&date).map_err(other)?;
        if !ocsp_response.is_empty() {
            trust
                .set_trust_ocsp_response(std::iter::once(ocsp_response))
                .map_err(other)?;
        }
        if !self.extra_roots.is_empty() {
            trust
                .set_anchor_certificates(&self.extra_roots)
                .map_err(other)?;
            trust
                .set_trust_anchor_certificates_only(false)
                .map_err(other)?;
        }
        trust
            .evaluate_with_error()
            .map_err(|error| Error::InvalidCertificate(certificate_error(error.code())))
    }
}

/// The trust failures rustls-platform-verifier 0.7 also tells apart.
fn certificate_error(code: isize) -> CertificateError {
    match i32::try_from(code) {
        Ok(base::errSecHostNameMismatch) => CertificateError::NotValidForName,
        Ok(base::errSecCreateChainFailed) => CertificateError::UnknownIssuer,
        Ok(base::errSecInvalidExtendedKeyUsage) => CertificateError::InvalidPurpose,
        Ok(base::errSecCertificateRevoked) => CertificateError::Revoked,
        _ => CertificateError::ApplicationVerificationFailure,
    }
}

fn bad_encoding() -> Error {
    Error::InvalidCertificate(CertificateError::BadEncoding)
}

fn other(error: impl std::fmt::Display) -> Error {
    Error::General(error.to_string())
}

impl ServerCertVerifier for OfflineVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let chain = std::iter::once(end_entity)
            .chain(intermediates)
            .map(|certificate| SecCertificate::from_der(certificate).map_err(|_| bad_encoding()))
            .collect::<Result<Vec<_>, _>>()?;
        let name = server_name.to_str();
        let name = name.strip_suffix('.').unwrap_or(&name);
        self.evaluate(&chain, name, ocsp_response, now)
            .map(|()| ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls12_signature(
            message,
            certificate,
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        verify_tls13_signature(
            message,
            certificate,
            signature,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}
