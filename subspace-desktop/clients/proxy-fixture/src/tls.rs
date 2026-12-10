//! A TLS destination for tests, whose certificate a test CA issued for one host.
use std::{
    io,
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use sha2::{Digest as _, Sha256};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};
use tokio_rustls::TlsAcceptor;

const POLL_INTERVAL: Duration = Duration::from_millis(5);
const DRAIN_BUFFER_BYTES: usize = 512;

/// A TLS server whose certificate a test CA issued for one host name or IP
/// address. It presents that certificate whatever name the client asks for,
/// so only the client's own check refuses another name.
pub struct TlsDestination {
    pub address: SocketAddr,
    /// The test CA, as PEM for a client's `ca_cert` and as DER for a trust store.
    pub ca_pem: String,
    pub ca_der: CertificateDer<'static>,
    /// The test CA's SHA-256 fingerprint in lower-case hexadecimal.
    pub ca_fingerprint: String,
    /// The server's own certificate, which the test CA issued.
    pub leaf_der: CertificateDer<'static>,
    /// Completed handshakes.
    pub handshakes: Arc<AtomicUsize>,
    /// Request heads received after successful TLS handshakes.
    pub requests: Arc<Mutex<Vec<Vec<u8>>>>,
}

impl TlsDestination {
    /// The client finishes its handshake before the server has counted it, so
    /// a test that stops at the handshake waits for the count here.
    // qual:api — the client tests stop at the handshake and wait for its count.
    pub async fn wait_for_handshakes(&self, count: usize) {
        while self.handshakes.load(Ordering::SeqCst) < count {
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    }
}

/// After each handshake, a `reply` is sent once the request head has been
/// read. Without one, the connection is drained until the client closes it.
// qual:api — the client tests use this fixture as their TLS destination.
pub async fn tls_destination(host: &str, reply: Option<&'static [u8]>) -> TlsDestination {
    start(host, reply, false, false, Chain::Leaf).await
}

/// A loopback IPv6 destination for direct connection tests.
// qual:test_helper
pub async fn tls_destination_ipv6(host: &str) -> TlsDestination {
    start(host, None, false, true, Chain::Leaf).await
}

/// A destination that sends its self-signed root as part of the TLS chain.
// qual:test_helper
pub async fn tls_destination_with_root(host: &str, reply: Option<&'static [u8]>) -> TlsDestination {
    start(host, reply, false, false, Chain::WithRoot).await
}

/// Like [`tls_destination`], but after its `reply` the server keeps the
/// connection open and sends nothing more, as a stalled stream would.
// qual:api — the update stream test needs a server that goes silent.
pub async fn tls_destination_stalling(host: &str, reply: &'static [u8]) -> TlsDestination {
    start(host, Some(reply), true, false, Chain::Leaf).await
}

/// A destination that presents its self-signed root, but a leaf another CA
/// issued, so the root a client pins does not vouch for the leaf.
// qual:test_helper
pub async fn tls_destination_with_foreign_leaf(
    host: &str,
    reply: Option<&'static [u8]>,
) -> TlsDestination {
    start(host, reply, false, false, Chain::ForeignLeaf).await
}

/// Like [`tls_destination_stalling`], but the chain includes the
/// self-signed root, so a fingerprint-pinned client gets past TLS.
// qual:test_helper
pub async fn tls_destination_stalling_with_root(
    host: &str,
    reply: &'static [u8],
) -> TlsDestination {
    start(host, Some(reply), true, false, Chain::WithRoot).await
}

// qual:allow(complexity, error_handling) reason: "Fixture setup panics on a bad harness, and it runs only in tests."
async fn start(
    host: &str,
    reply: Option<&'static [u8]>,
    hold: bool,
    ipv6: bool,
    chain: Chain,
) -> TlsDestination {
    let (ca_pem, ca_der, leaf_der, acceptor) = tls_acceptor(host, chain);
    let bind = if ipv6 { "[::1]:0" } else { "127.0.0.1:0" };
    let listener = TcpListener::bind(bind).await.unwrap();
    let address = listener.local_addr().unwrap();
    let handshakes = Arc::new(AtomicUsize::new(0));
    let counted = handshakes.clone();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = Arc::clone(&requests);
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let (acceptor, counted, captured) =
                (acceptor.clone(), counted.clone(), captured.clone());
            tokio::spawn(
                async move { serve(acceptor, socket, (reply, hold), counted, captured).await },
            );
        }
    });
    let ca_fingerprint = Sha256::digest(&ca_der)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    TlsDestination {
        address,
        ca_pem,
        ca_der,
        leaf_der,
        ca_fingerprint,
        handshakes,
        requests,
    }
}

/// What a test server presents: its leaf alone, the leaf and its self-signed
/// root, or the root with a leaf another CA issued.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Chain {
    Leaf,
    WithRoot,
    ForeignLeaf,
}

/// A test certificate authority: its key and the parameters it issues with.
fn authority() -> (rcgen::KeyPair, rcgen::CertificateParams) {
    let key = rcgen::KeyPair::generate().unwrap();
    let mut params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    (key, params)
}

// qual:allow(complexity, error_handling) reason: "Fixture setup panics on a bad harness, and it runs only in tests."
fn tls_acceptor(
    host: &str,
    chain: Chain,
) -> (
    String,
    CertificateDer<'static>,
    CertificateDer<'static>,
    TlsAcceptor,
) {
    let (ca_key, ca_params) = authority();
    let ca = ca_params.self_signed(&ca_key).unwrap();
    let (signer_key, signer_params) = if chain == Chain::ForeignLeaf {
        authority()
    } else {
        (ca_key, ca_params)
    };
    let issuer = rcgen::Issuer::from_params(&signer_params, &signer_key);
    let leaf_key = rcgen::KeyPair::generate().unwrap();
    let leaf = rcgen::CertificateParams::new(vec![host.to_owned()])
        .unwrap()
        .signed_by(&leaf_key, &issuer)
        .unwrap();
    let key = PrivateKeyDer::try_from(leaf_key.serialize_der()).unwrap();
    let mut presented = vec![leaf.der().clone()];
    if chain != Chain::Leaf {
        presented.push(ca.der().clone());
    }
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(presented, key)
    .unwrap();
    (
        ca.pem(),
        ca.der().clone(),
        leaf.der().clone(),
        TlsAcceptor::from(Arc::new(config)),
    )
}

async fn serve(
    acceptor: TlsAcceptor,
    socket: TcpStream,
    (reply, hold): (Option<&[u8]>, bool),
    handshakes: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<Vec<u8>>>>,
) {
    let Ok(mut tls) = acceptor.accept(socket).await else {
        return;
    };
    handshakes.fetch_add(1, Ordering::SeqCst);
    match reply {
        Some(reply) => {
            if let Ok(head) = read_head(&mut tls).await
                && let Ok(mut captured) = requests.lock()
            {
                captured.push(head);
            }
            let _ = tls.write_all(reply).await;
            if hold {
                drain(&mut tls).await;
            } else {
                let _ = tls.shutdown().await;
            }
        }
        None => drain(&mut tls).await,
    }
}

async fn drain<S: AsyncRead + Unpin>(stream: &mut S) {
    let mut sink = [0; DRAIN_BUFFER_BYTES];
    while matches!(stream.read(&mut sink).await, Ok(read) if read > 0) {}
}

async fn read_head<S: AsyncRead + Unpin>(stream: &mut S) -> io::Result<Vec<u8>> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        let mut byte = [0; 1];
        if stream.read(&mut byte).await? == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        head.push(byte[0]);
    }
    Ok(head)
}
