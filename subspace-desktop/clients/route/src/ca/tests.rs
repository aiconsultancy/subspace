use super::PrivateCa;
use subspace_proxy_fixture::tls_destination;

#[tokio::test]
async fn trusts_only_a_certificate_with_the_pinned_fingerprint() {
    let ca = tls_destination("api.example.invalid", None).await;
    let pinned = PrivateCa::new(&ca.ca_pem, &ca.ca_fingerprint).unwrap();
    assert_eq!(pinned.certificate.as_ref(), Some(&ca.ca_der));
    assert!(PrivateCa::new(&ca.ca_pem, &ca.ca_fingerprint.to_ascii_uppercase()).is_ok());
    assert_eq!(
        format!("{pinned:?}"),
        format!("PrivateCa({:?})", ca.ca_fingerprint)
    );

    let other = tls_destination("api.example.invalid", None).await;
    assert!(PrivateCa::new(&other.ca_pem, &ca.ca_fingerprint).is_err());
    assert!(PrivateCa::new(&ca.ca_pem, "").is_err());
    assert!(PrivateCa::new("not a certificate", &ca.ca_fingerprint).is_err());
    assert!(PrivateCa::from_fingerprint(&ca.ca_fingerprint.to_ascii_uppercase()).is_ok());
    assert!(PrivateCa::from_fingerprint(&"x".repeat(64)).is_err());
    assert!(PrivateCa::from_fingerprint(&"a".repeat(63)).is_err());
    assert!(PrivateCa::from_fingerprint(&"a".repeat(65)).is_err());
    for stray in ["+", "-", " ", "_", "g"] {
        let fingerprint = format!("{stray}{}", "a".repeat(63));
        assert!(
            PrivateCa::from_fingerprint(&fingerprint).is_err(),
            "{fingerprint}"
        );
    }
}
