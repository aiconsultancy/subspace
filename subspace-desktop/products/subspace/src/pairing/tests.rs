#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Write as _};
use std::net::TcpListener;
use std::os::unix::fs::PermissionsExt as _;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::Duration;

use rustls::pki_types::PrivatePkcs8KeyDer;
use subspace_framework::core::{Secret, vault};
use ureq::tls::{Certificate, RootCerts, TlsConfig};
use url::Url;

use super::{Device, Enrollment, bind_invite, check_identity_store};
use crate::launch::PairingProblem;

const TIMEOUT: Duration = Duration::from_secs(5);
const INVITE: &str = "spair1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

#[test]
fn https_pairing_saves_the_device_only_after_api_confirmation() {
    for (status, paired) in [("200 OK", true), ("302 Found", false)] {
        let (base, http, server) = pairing_server(&[
            ("POST /api/v1/pairing/redeem", "200 OK"),
            ("GET /api/v1/me", status),
        ]);
        let profile = tempfile::tempdir().unwrap();
        let invite = profile.path().join("device-invite");
        let contents = if paired {
            bind_invite(INVITE.into(), &base).unwrap()
        } else {
            INVITE.into()
        };
        fs::write(&invite, contents).unwrap();
        fs::set_permissions(&invite, fs::Permissions::from_mode(0o600)).unwrap();
        let enrollment = Enrollment {
            store: vault::file(profile.path().join("paired-device.json")),
            active: "active".into(),
            pending: "pending".into(),
            base,
            http,
        };

        let result = enrollment.enroll(profile.path(), Some("device-invite"));
        assert_eq!(result.is_ok(), paired, "{status}");
        assert_eq!(enrollment.saved("active").unwrap().is_some(), paired);
        assert_eq!(invite.exists(), !paired);
        if paired {
            assert!(enrollment.enroll(profile.path(), None).is_ok());
        }
        server.recv_timeout(TIMEOUT).unwrap();
    }
}

#[test]
fn confirming_a_pending_device_preserves_an_unused_invite() {
    let (base, http, server) = pairing_server(&[("GET /api/v1/me", "200 OK")]);
    let profile = tempfile::tempdir().unwrap();
    let invite = profile.path().join("device-invite");
    let other = Url::parse("https://other.example.com").unwrap();
    let contents = bind_invite(INVITE.into(), &other).unwrap();
    fs::write(&invite, &contents).unwrap();
    fs::set_permissions(&invite, fs::Permissions::from_mode(0o600)).unwrap();
    let enrollment = Enrollment {
        store: vault::file(profile.path().join("paired-device.json")),
        active: "active".into(),
        pending: "pending".into(),
        base,
        http,
    };
    let device = serde_json::to_string(&Device::generate().unwrap()).unwrap();
    enrollment
        .store
        .save(&enrollment.pending, &Secret::new(device))
        .unwrap();

    enrollment
        .enroll(profile.path(), Some("device-invite"))
        .unwrap();
    assert!(enrollment.saved("active").unwrap().is_some());
    assert_eq!(fs::read_to_string(&invite).unwrap(), contents);
    server.recv_timeout(TIMEOUT).unwrap();
}

#[test]
fn a_fresh_pairing_keeps_no_key_without_a_usable_invite() {
    let profile = tempfile::tempdir().unwrap();
    let store = profile.path().join("paired-device.json");
    let enrollment = Enrollment {
        store: vault::file(store.clone()),
        active: "active".into(),
        pending: "pending".into(),
        base: Url::parse("https://api.example.com").unwrap(),
        http: ureq::Agent::new_with_defaults(),
    };
    let missing = enrollment.enroll(profile.path(), Some("device-invite"));
    assert_eq!(missing.err().unwrap().kind, PairingProblem::MissingInvite);
    let invite = profile.path().join("device-invite");
    for (text, mode) in [("spair1.short", 0o600), (INVITE, 0o644)] {
        fs::write(&invite, text).unwrap();
        fs::set_permissions(&invite, fs::Permissions::from_mode(mode)).unwrap();
        let invalid = enrollment.enroll(profile.path(), Some("device-invite"));
        assert_eq!(invalid.err().unwrap().kind, PairingProblem::InvalidInvite);
    }
    assert!(!store.exists());
}

#[test]
fn an_unreadable_identity_store_is_never_read_as_empty() {
    let profile = tempfile::tempdir().unwrap();
    let store = profile.path().join("paired-device.json");
    assert!(check_identity_store(&store).is_ok());
    for text in ["{", "[]", r#"{"origin:device": 1}"#] {
        fs::write(&store, text).unwrap();
        let error = check_identity_store(&store).unwrap_err();
        assert_eq!(error.kind, PairingProblem::UnreadableIdentity);
        assert_eq!(fs::read_to_string(&store).unwrap(), text);
    }
    fs::write(&store, r#"{"origin:device": "{}"}"#).unwrap();
    assert!(check_identity_store(&store).is_ok());
}

fn pairing_server(exchanges: &[(&'static str, &'static str)]) -> (Url, ureq::Agent, Receiver<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = Url::parse(&format!("https://{}/api", listener.local_addr().unwrap())).unwrap();
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
    let tls = TlsConfig::builder()
        .root_certs(RootCerts::new_with_certs(&[Certificate::from_der(
            cert.der().as_ref(),
        )
        .to_owned()]))
        .unversioned_rustls_crypto_provider(Arc::new(rustls::crypto::aws_lc_rs::default_provider()))
        .build();
    let http = ureq::Agent::config_builder()
        .https_only(true)
        .max_redirects(0)
        .timeout_global(Some(TIMEOUT))
        .proxy(None)
        .tls_config(tls)
        .build()
        .into();
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(
        vec![cert.der().clone()],
        PrivatePkcs8KeyDer::from(signing_key.serialize_der()).into(),
    )
    .unwrap();
    let (done, server) = mpsc::channel();
    let exchanges = exchanges.to_vec();
    thread::spawn(move || {
        let config = Arc::new(config);
        for (method, response) in exchanges {
            let (socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(TIMEOUT)).unwrap();
            socket.set_write_timeout(Some(TIMEOUT)).unwrap();
            let conn = rustls::ServerConnection::new(config.clone()).unwrap();
            let mut stream = BufReader::new(rustls::StreamOwned::new(conn, socket));
            assert_request(&mut stream, method);
            write!(
                stream.get_mut(),
                "HTTP/1.1 {response}\r\nLocation: /unexpected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            )
            .unwrap();
            stream.get_mut().flush().unwrap();
        }
        done.send(()).unwrap();
    });
    (base, http, server)
}

fn assert_request(stream: &mut impl BufRead, method: &str) {
    let mut headers = String::new();
    loop {
        assert!(stream.read_line(&mut headers).unwrap() > 0);
        if headers.ends_with("\r\n\r\n") {
            break;
        }
    }
    assert!(headers.starts_with(method), "{method}");
    let headers = headers.to_ascii_lowercase();
    if method.starts_with("POST") {
        let length = headers
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut body = vec![0; length];
        stream.read_exact(&mut body).unwrap();
        let data: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(data["invite"], INVITE);
    } else {
        assert!(headers.contains("authorization: bearer "));
    }
}
