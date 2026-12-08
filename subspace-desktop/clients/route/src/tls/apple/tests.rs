use super::OfflineVerifier;
use rustls::{
    CertificateError, Error,
    pki_types::{CertificateDer, UnixTime},
};
use security_framework::certificate::SecCertificate;
use std::sync::Arc;
use subspace_proxy_fixture::tls_destination;

fn verifier(roots: Vec<CertificateDer<'static>>) -> OfflineVerifier {
    OfflineVerifier::new(
        roots,
        Arc::new(rustls::crypto::aws_lc_rs::default_provider()),
    )
    .unwrap()
}

#[tokio::test]
async fn trusts_an_added_root_for_its_name_only_and_nothing_unknown() {
    let destination = tls_destination("api.example.invalid", None).await;
    let chain = [SecCertificate::from_der(&destination.leaf_der).unwrap()];
    let now = UnixTime::now();
    let trusting = verifier(vec![destination.ca_der.clone()]);
    trusting
        .evaluate(&chain, "api.example.invalid", &[], now)
        .unwrap();
    assert_eq!(
        trusting.evaluate(&chain, "other.example.invalid", &[], now),
        Err(Error::InvalidCertificate(CertificateError::NotValidForName))
    );
    assert!(
        verifier(Vec::new())
            .evaluate(&chain, "api.example.invalid", &[], now)
            .is_err(),
        "system trust does not know the test CA, and fetches nothing to find it"
    );
}
