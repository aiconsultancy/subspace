use std::sync::Arc;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use p256::ecdsa::{Signature, VerifyingKey, signature::Verifier as _};
use rustls::pki_types::PrivateKeyDer;
use sha2::{Digest as _, Sha256};
use subspace_framework::core::Secret;
use tokio::{
    io::{AsyncReadExt as _, AsyncWriteExt as _},
    net::TcpListener,
    sync::oneshot,
};
use tokio_rustls::TlsAcceptor;

use super::{CREATED, Key, ME, PROBE, PairingClient, device_token};

struct Captured {
    head: String,
    body: Vec<u8>,
}

async fn fixture(reply: &'static [u8]) -> (PairingClient, oneshot::Receiver<Captured>) {
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let mut params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ca = params.self_signed(&ca_key).unwrap();
    let issuer = rcgen::Issuer::from_params(&params, &ca_key);
    let key = rcgen::KeyPair::generate().unwrap();
    let leaf = rcgen::CertificateParams::new(vec!["127.0.0.1".into()])
        .unwrap()
        .signed_by(&key, &issuer)
        .unwrap();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![leaf.der().clone(), ca.der().clone()],
        PrivateKeyDer::try_from(key.serialize_der()).unwrap(),
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let fingerprint = Sha256::digest(ca.der())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let client = PairingClient::direct(&format!("https://{address}"), Some(&fingerprint)).unwrap();
    let (send, receive) = oneshot::channel();
    tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut stream = TlsAcceptor::from(Arc::new(config))
            .accept(socket)
            .await
            .unwrap();
        let request = read_request(&mut stream).await;
        send.send(request).ok().unwrap();
        stream.write_all(reply).await.unwrap();
        stream.shutdown().await.unwrap();
    });
    (client, receive)
}

async fn read_request(stream: &mut (impl tokio::io::AsyncRead + Unpin)) -> Captured {
    let mut data = Vec::new();
    let end = loop {
        let mut buffer = [0; 2048];
        let read = stream.read(&mut buffer).await.unwrap();
        assert!(read > 0);
        data.extend_from_slice(&buffer[..read]);
        if let Some(end) = data.windows(4).position(|part| part == b"\r\n\r\n") {
            break end + 4;
        }
    };
    let head = String::from_utf8(data[..end].to_vec()).unwrap();
    let length = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
    while data.len() - end < length {
        let mut buffer = [0; 2048];
        let read = stream.read(&mut buffer).await.unwrap();
        assert!(read > 0);
        data.extend_from_slice(&buffer[..read]);
    }
    Captured {
        head,
        body: data[end..end + length].to_vec(),
    }
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim())
}

#[tokio::test]
async fn captures_real_pairing_requests_and_verifies_the_device_jws() {
    let key = Key(p256::ecdsa::SigningKey::from_slice(&[7; 32]).unwrap());
    let certificate = device_token::certificate(&key).unwrap();
    let (client, capture) = fixture(PROBE).await;
    tokio::task::spawn_blocking(move || client.profile())
        .await
        .unwrap();
    let request = capture.await.unwrap();
    assert!(request.head.starts_with("GET /api/v1/pairing HTTP/1.1\r\n"));
    assert!(header(&request.head, "authorization").is_none());
    assert!(request.body.is_empty());
    assert_eq!(
        header(&request.head, "user-agent"),
        Some(crate::transport::USER_AGENT)
    );
    assert_eq!(header(&request.head, "accept"), Some("application/json"));

    let (client, capture) = fixture(CREATED).await;
    let submitted = certificate.clone();
    tokio::task::spawn_blocking(move || {
        client.redeem(&Secret::new("spair1.fixture"), &submitted, "Phone")
    })
    .await
    .unwrap();
    let request = capture.await.unwrap();
    assert!(
        request
            .head
            .starts_with("POST /api/v1/pairing/redeem HTTP/1.1\r\n")
    );
    assert_eq!(
        header(&request.head, "content-type"),
        Some("application/json")
    );
    assert!(header(&request.head, "authorization").is_none());
    let body: serde_json::Value = serde_json::from_slice(&request.body).unwrap();
    assert_eq!(
        body,
        serde_json::json!({"invite": "spair1.fixture", "certificate": certificate, "label": "Phone"})
    );

    verify_confirmation(key, certificate).await;
}

async fn verify_confirmation(key: Key, certificate: String) {
    let (client, capture) = fixture(ME).await;
    let submitted = certificate.clone();
    let before = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    tokio::task::spawn_blocking(move || {
        client.confirm(&key, &submitted, "https://api.example.test")
    })
    .await
    .unwrap();
    let after = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let request = capture.await.unwrap();
    assert!(request.head.starts_with("GET /api/v1/me HTTP/1.1\r\n"));
    assert!(request.body.is_empty());
    let token = header(&request.head, "authorization")
        .unwrap()
        .strip_prefix("Bearer ")
        .unwrap();
    verify_token(token, &certificate, before, after);
    verify_redaction(token, &certificate);
}

fn verify_token(token: &str, certificate: &str, before: u64, after: u64) {
    let parts: Vec<_> = token.split('.').collect();
    assert_eq!(parts.len(), 3);
    let protected: serde_json::Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[0]).unwrap()).unwrap();
    let claims: serde_json::Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap()).unwrap();
    let pem = x509_parser::pem::parse_x509_pem(certificate.as_bytes())
        .unwrap()
        .1;
    let (_, cert) = x509_parser::parse_x509_certificate(&pem.contents).unwrap();
    let fingerprint = Sha256::digest(&pem.contents)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    assert_eq!(protected["alg"], "ES256");
    assert_eq!(protected["typ"], "subspace-device+jwt");
    assert_eq!(protected["kid"], fingerprint);
    assert_eq!(claims["iss"], "subspace-device");
    assert_eq!(claims["sub"], fingerprint);
    assert_eq!(claims["aud"], "https://api.example.test");
    let iat = claims["iat"].as_u64().unwrap();
    assert!((before..=after).contains(&iat));
    assert_eq!(claims["exp"].as_u64().unwrap(), iat + 120);
    assert!(uuid::Uuid::parse_str(claims["jti"].as_str().unwrap()).is_ok());
    let public_key =
        VerifyingKey::from_sec1_bytes(cert.public_key().subject_public_key.data.as_ref()).unwrap();
    let signature = Signature::from_slice(&URL_SAFE_NO_PAD.decode(parts[2]).unwrap()).unwrap();
    public_key
        .verify(format!("{}.{}", parts[0], parts[1]).as_bytes(), &signature)
        .unwrap();
}

fn verify_redaction(token: &str, certificate: &str) {
    // Answer, Outcome and Profile deliberately implement neither Debug nor
    // Display. Check the formattable secrets and every public transport error.
    let invite = "spair1.fixture";
    let errors = [
        crate::Error::SignInNeeded,
        crate::Error::Forbidden,
        crate::Error::NotFound,
        crate::Error::InvalidResponse,
        crate::Error::InvalidRequest,
        crate::Error::OrganisationNeeded,
        crate::Error::MissingRoot,
        crate::Error::RootMismatch,
        crate::Error::SigningFailed,
        crate::Error::Network,
        crate::Error::ProxyRefused,
        crate::Error::UnexpectedStatus(503),
    ];
    let mut rendered = vec![
        format!("{:?}", Secret::new(token)),
        format!("{}", Secret::new(token)),
        format!("{:?}", Secret::new(invite)),
        format!("{}", Secret::new(invite)),
    ];
    for error in errors {
        rendered.push(format!("{error:?}"));
        rendered.push(format!("{error}"));
    }
    for value in rendered {
        assert!(!value.contains(token));
        assert!(!value.contains(invite));
        assert!(!value.contains(certificate));
    }
}
