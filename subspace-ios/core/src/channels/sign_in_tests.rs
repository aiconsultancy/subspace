//! Dials that sign in with a login the app's provider issues.

use std::sync::{Arc, Mutex, mpsc};
use std::time::{Duration, Instant};

use base64::Engine as _;
use sha2::Digest as _;
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};

use super::{
    ChannelsClient, IrcConnectionStatus, IrcCredentialError, IrcCredentialProvider, IrcIssuedLogin,
    IrcNetworkConfig, NetworkPath,
};

const WAIT: Duration = Duration::from_secs(15);

/// Issues `passwords` in turn, then fails, and records refusals.
struct Provider {
    passwords: Mutex<Vec<&'static str>>,
    refused: Arc<Mutex<Vec<String>>>,
}

impl IrcCredentialProvider for Provider {
    fn issue_login(&self, _network_id: String) -> Result<IrcIssuedLogin, IrcCredentialError> {
        let mut passwords = self.passwords.lock().unwrap();
        if passwords.is_empty() {
            return Err(IrcCredentialError::Unavailable);
        }
        Ok(IrcIssuedLogin {
            nickname: "ada".to_owned(),
            username: "ada@0123456789abcdef".to_owned(),
            password: passwords.remove(0).to_owned(),
        })
    }

    fn login_refused(&self, network_id: String) {
        self.refused.lock().unwrap().push(network_id);
    }
}

/// How the server answers a dial's SASL exchange.
#[derive(Clone, Copy)]
enum Answer {
    /// `904`, then nothing more.
    Fail,
    /// `903`, then a welcome after `CAP END`.
    Accept,
    /// No SASL offered: a welcome after `CAP END`.
    WelcomeWithoutSasl,
}

/// A TLS IRC server answering one dial per entry of `answers`, reporting
/// each dial's lines once it closes.
fn spawn_server(answers: Vec<Answer>) -> (u16, String, mpsc::Receiver<Vec<String>>) {
    let ca_key = rcgen::KeyPair::generate().unwrap();
    let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    let ca = ca_params.self_signed(&ca_key).unwrap();
    let issuer = rcgen::Issuer::from_params(&ca_params, &ca_key);
    let leaf_key = rcgen::KeyPair::generate().unwrap();
    let leaf = rcgen::CertificateParams::new(vec!["127.0.0.1".to_owned()])
        .unwrap()
        .signed_by(&leaf_key, &issuer)
        .unwrap();
    let key_der = rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into());
    let fingerprint: String = sha2::Sha256::digest(ca.der().as_ref())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let server_config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .unwrap()
    .with_no_client_auth()
    .with_single_cert(vec![leaf.der().clone(), ca.der().clone()], key_der)
    .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_config));
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let (dials, received) = mpsc::channel();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async move {
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            for answer in answers {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(stream) = acceptor.accept(stream).await else {
                    return;
                };
                let lines = serve(stream, answer).await;
                if dials.send(lines).is_err() {
                    return;
                }
            }
        });
    });
    (port, fingerprint, received)
}

async fn serve(
    stream: tokio_rustls::server::TlsStream<tokio::net::TcpStream>,
    answer: Answer,
) -> Vec<String> {
    let (read, mut write) = tokio::io::split(stream);
    let mut reader = tokio::io::BufReader::new(read);
    let mut seen = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        match tokio::time::timeout(WAIT, reader.read_line(&mut line)).await {
            Ok(Ok(0) | Err(_)) | Err(_) => break,
            Ok(Ok(_)) => {}
        }
        let line = line.trim_end_matches(['\r', '\n']).to_owned();
        let reply = match line.as_str() {
            "CAP LS 302" => match answer {
                Answer::WelcomeWithoutSasl => ":irc.test CAP * LS :message-tags\r\n".to_owned(),
                _ => ":irc.test CAP * LS :sasl=PLAIN\r\n".to_owned(),
            },
            "AUTHENTICATE PLAIN" => "AUTHENTICATE +\r\n".to_owned(),
            "CAP END" => ":irc.test 001 ada :Welcome\r\n:irc.test 376 ada :End\r\n".to_owned(),
            other if other.starts_with("CAP REQ ") => {
                let caps = other["CAP REQ ".len()..].trim_start_matches(':');
                format!(":irc.test CAP * ACK :{caps}\r\n")
            }
            other if other.starts_with("AUTHENTICATE ") => match answer {
                Answer::Fail => ":irc.test 904 ada :SASL authentication failed\r\n".to_owned(),
                _ => ":irc.test 900 ada ada!a@h ada :Logged in\r\n:irc.test 903 ada :SASL ok\r\n"
                    .to_owned(),
            },
            _ => String::new(),
        };
        seen.push(line);
        if !reply.is_empty() && write.write_all(reply.as_bytes()).await.is_err() {
            break;
        }
    }
    seen
}

fn config(port: u16, fingerprint: String) -> IrcNetworkConfig {
    IrcNetworkConfig {
        id: "local".to_owned(),
        name: "Local".to_owned(),
        host: "127.0.0.1".to_owned(),
        port,
        tls: true,
        nickname: "placeholder".to_owned(),
        alt_nicks: vec![],
        username: "ada".to_owned(),
        realname: "Ada".to_owned(),
        sasl: true,
        channels: vec![],
        auto_connect: true,
        highlights: vec![],
        ca_fingerprint: Some(fingerprint),
        path: NetworkPath::ExistingNetwork,
    }
}

/// The client with a provider issuing `passwords`, and its refusals.
fn client_issuing(passwords: Vec<&'static str>) -> (Arc<ChannelsClient>, Arc<Mutex<Vec<String>>>) {
    let refused = Arc::new(Mutex::new(Vec::new()));
    let client = ChannelsClient::new().unwrap();
    client.set_credential_provider(Some(Box::new(Provider {
        passwords: Mutex::new(passwords),
        refused: Arc::clone(&refused),
    })));
    (client, refused)
}

/// The decoded SASL PLAIN password a dial sent.
fn plain_password(lines: &[String]) -> String {
    let payload = lines
        .iter()
        .find_map(|line| {
            line.strip_prefix("AUTHENTICATE ")
                .filter(|rest| *rest != "PLAIN")
        })
        .expect("no SASL payload");
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .unwrap();
    let decoded = String::from_utf8(decoded).unwrap();
    decoded.rsplit('\0').next().unwrap().to_owned()
}

/// Waits for the `local` network's status to satisfy `ready`.
fn wait_for_status(
    client: &ChannelsClient,
    ready: impl Fn(&IrcConnectionStatus) -> bool,
) -> IrcConnectionStatus {
    let deadline = Instant::now() + WAIT;
    loop {
        let snapshot = client.snapshot();
        if let Some(network) = snapshot
            .networks
            .iter()
            .find(|network| network.id == "local")
            && ready(&network.status)
        {
            return network.status.clone();
        }
        assert!(Instant::now() < deadline, "timed out: {snapshot:?}");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn a_refused_login_leaves_before_registering_and_the_next_dial_is_issued_afresh() {
    let (port, fingerprint, dials) = spawn_server(vec![Answer::Fail, Answer::Accept]);
    let (client, refused) = client_issuing(vec!["expired-fixture", "fresh-fixture"]);
    client
        .configure_networks(vec![config(port, fingerprint)], vec![])
        .unwrap();

    let first = dials.recv_timeout(WAIT).unwrap();
    assert_eq!(plain_password(&first), "expired-fixture");
    assert!(
        !first.iter().any(|line| line == "CAP END"),
        "a refused login must not register: {first:?}"
    );
    assert!(
        first.iter().any(|line| line.starts_with("QUIT")),
        "{first:?}"
    );
    let status = wait_for_status(&client, |status| {
        matches!(status, IrcConnectionStatus::SignInRefused { .. })
    });
    assert!(
        matches!(
            status,
            IrcConnectionStatus::SignInRefused { attempt: 1, .. }
        ),
        "{status:?}"
    );
    assert_eq!(*refused.lock().unwrap(), vec!["local".to_owned()]);

    let status = wait_for_status(&client, |status| {
        matches!(status, IrcConnectionStatus::Connected { .. })
    });
    assert_eq!(
        status,
        IrcConnectionStatus::Connected {
            nick: "ada".to_owned()
        }
    );
    client.shutdown();
    let second = dials.recv_timeout(WAIT).unwrap();
    assert_eq!(plain_password(&second), "fresh-fixture");
    assert!(second.iter().any(|line| line == "CAP END"), "{second:?}");
}

#[test]
fn a_server_that_registers_without_sasl_is_a_refused_sign_in() {
    let (port, fingerprint, dials) = spawn_server(vec![Answer::WelcomeWithoutSasl]);
    let (client, refused) = client_issuing(vec!["unused-fixture"]);
    client
        .configure_networks(vec![config(port, fingerprint)], vec![])
        .unwrap();

    wait_for_status(&client, |status| {
        matches!(status, IrcConnectionStatus::SignInRefused { .. })
    });
    assert_eq!(*refused.lock().unwrap(), vec!["local".to_owned()]);
    client.shutdown();
    let first = dials.recv_timeout(WAIT).unwrap();
    assert!(
        !first.iter().any(|line| line.starts_with("JOIN")),
        "{first:?}"
    );
}

#[test]
fn without_a_provider_a_sign_in_network_retries_without_sending_anything_secret() {
    let (port, fingerprint, dials) = spawn_server(vec![Answer::Accept]);
    let client = ChannelsClient::new().unwrap();
    client
        .configure_networks(vec![config(port, fingerprint)], vec![])
        .unwrap();

    let status = wait_for_status(&client, |status| {
        matches!(status, IrcConnectionStatus::Reconnecting { .. })
    });
    assert!(
        matches!(&status, IrcConnectionStatus::Reconnecting { error, .. }
            if error == "No IRC sign-in is available yet"),
        "{status:?}"
    );
    client.shutdown();
    let first = dials.recv_timeout(WAIT).unwrap();
    assert!(
        !first.iter().any(|line| line.starts_with("AUTHENTICATE ")),
        "{first:?}"
    );
}

#[test]
fn reconfiguring_a_sign_in_network_keeps_its_connection() {
    let (client, _) = client_issuing(vec![]);
    let network = config(6697, "ab".repeat(32));
    client
        .configure_networks(vec![network.clone()], vec![])
        .unwrap();
    let generation = |client: &ChannelsClient| {
        client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation
    };
    let before = generation(&client);
    client.configure_networks(vec![network], vec![]).unwrap();
    assert_eq!(generation(&client), before);
    client.shutdown();
}

#[test]
fn an_issued_login_never_shows_its_password() {
    let login = IrcIssuedLogin {
        nickname: "ada".to_owned(),
        username: "ada@0123456789abcdef".to_owned(),
        password: "pw-fixture".to_owned(),
    };
    let shown = format!("{login:?}");
    assert!(shown.contains("ada@0123456789abcdef") && !shown.contains("pw-fixture"));
}

#[test]
fn a_login_irc_cannot_carry_is_not_sent() {
    for (nickname, username, password) in [
        ("ada bob", "ada@x", "pw"),
        ("ada", "ada x", "pw"),
        ("ada", "", "pw"),
        ("ada", "ada@x", ""),
        ("ada", "ada@x", "p\0w"),
    ] {
        let login = IrcIssuedLogin {
            nickname: nickname.to_owned(),
            username: username.to_owned(),
            password: password.to_owned(),
        };
        assert!(
            super::sign_in::issued(login).is_err(),
            "{nickname:?} {username:?}"
        );
    }
}
