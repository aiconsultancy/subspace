//! Device authentication for the blocking API client.
use std::sync::Arc;

use subspace_client_route::Route;
use ureq::{
    SendBody,
    http::{HeaderValue, Request},
    middleware::MiddlewareNext,
};

use crate::{
    Backend, Client, Error,
    device_token::{self, DeviceSigner},
    native,
};

const ACCOUNT_HEX_DIGITS: usize = 16;
const HEX_RADIX: u32 = 16;

pub(crate) struct DeviceAuth {
    signer: Arc<dyn DeviceSigner + Send + Sync>,
    fingerprint: String,
    audience: String,
    origin: url::Origin,
}

/// A device client's own failure, boxed for ureq. Only this type is unwrapped
/// back into an [`Error`], so other errors that ureq boxes keep their mapping.
#[derive(Debug, thiserror::Error)]
#[error(transparent)]
pub(crate) struct DeviceFailure(pub(crate) Error);

fn failed(error: Error) -> ureq::Error {
    ureq::Error::Other(Box::new(DeviceFailure(error)))
}

impl Client {
    /// A device client signs each blocking request separately. The caller
    /// must run calls, including key callbacks, away from its UI thread.
    /// The separate update-stream transport is disabled for this client.
    // qual:api — the mobile core owns the device signer.
    pub fn with_device(
        origin: &str,
        signer: Arc<dyn DeviceSigner + Send + Sync>,
        certificate: &str,
        audience: &str,
        route: Route,
    ) -> Result<Self, Error> {
        let base = native::api_base(origin)?;
        if base.scheme() != "https" || audience.is_empty() {
            return Err(Error::InvalidRequest);
        }
        // A SOCKS route is accepted once it passes the route gate (task 10).
        if !matches!(route, Route::DirectVerified { .. }) {
            return Err(Error::InvalidRequest);
        }
        let fingerprint = device_token::fingerprint_pem(certificate)?;
        let account = u64::from_str_radix(&fingerprint[..ACCOUNT_HEX_DIGITS], HEX_RADIX)
            .map_err(|_| Error::InvalidRequest)?;
        let auth = Arc::new(DeviceAuth {
            signer,
            fingerprint,
            audience: audience.to_owned(),
            origin: base.origin(),
        });
        let middleware = Arc::clone(&auth);
        let builder = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .middleware(move |request: Request<SendBody>, next: MiddlewareNext| {
                middleware.send(request, next)
            });
        let agent = native::routed(builder, &route, false)?;
        Ok(Self {
            base,
            agent,
            access_jwt: None,
            device_account: Some(account),
            device: Some(auth),
            live: false,
            native_lease: None,
            backend: Backend::Subspace,
            org: None,
            route,
        })
    }
}

impl DeviceAuth {
    /// A fresh signed bearer for one request.
    pub(crate) fn bearer(&self) -> Result<HeaderValue, Error> {
        let token = device_token::token(self.signer.as_ref(), &self.fingerprint, &self.audience)
            .map_err(|_| Error::SigningFailed)?;
        let mut value: HeaderValue = format!("Bearer {}", token.expose())
            .parse()
            .map_err(|_| Error::SigningFailed)?;
        value.set_sensitive(true);
        Ok(value)
    }

    fn send(
        &self,
        mut request: Request<SendBody>,
        next: MiddlewareNext,
    ) -> Result<ureq::http::Response<ureq::Body>, ureq::Error> {
        let valid_target = url::Url::parse(&request.uri().to_string()).is_ok_and(|url| {
            url.origin() == self.origin
                && url.username().is_empty()
                && url.password().is_none()
                && url.path().starts_with("/api/v1/")
        });
        if !valid_target {
            return Err(failed(Error::InvalidRequest));
        }
        let value = self.bearer().map_err(failed)?;
        request
            .headers_mut()
            .insert(ureq::http::header::AUTHORIZATION, value);
        let response = next.handle(request)?;
        if response.status() != ureq::http::StatusCode::UNAUTHORIZED {
            return Ok(response);
        }
        // A refusal without a problem document came from a proxy, not the API.
        if crate::transport::is_access_challenge(&response) {
            return Err(failed(Error::SignInNeeded));
        }
        let revoked = crate::transport::read_json::<Problem>(response)
            .is_ok_and(|problem| problem.kind == DEVICE_REVOKED);
        let error = if revoked {
            Error::DeviceRevoked
        } else {
            Error::SignInNeeded
        };
        Err(failed(error))
    }
}

const DEVICE_REVOKED: &str = "urn:subspace:problem:device-revoked";

#[derive(serde::Deserialize)]
struct Problem {
    #[serde(rename = "type")]
    kind: String,
}

#[cfg(test)]
mod tests {
    use super::{Client, DeviceAuth, DeviceSigner, Error, device_token};
    use crate::IssueUpdate;
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use p256::ecdsa::{Signature, SigningKey, signature::Signer as _};
    use std::{
        io::{Read as _, Write as _},
        net::TcpListener,
        sync::Arc,
        thread,
    };
    use subspace_client_route::Route;
    use ureq::{SendBody, http::Request, middleware::MiddlewareNext};

    struct Key(SigningKey);
    impl DeviceSigner for Key {
        fn algorithm(&self) -> device_token::Algorithm {
            device_token::Algorithm::P256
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

    struct UnavailableKey;
    impl DeviceSigner for UnavailableKey {
        fn algorithm(&self) -> device_token::Algorithm {
            device_token::Algorithm::P256
        }
        fn public_key(&self) -> Result<Vec<u8>, Error> {
            Err(Error::SigningFailed)
        }
        fn sign(&self, _: &[u8]) -> Result<Vec<u8>, Error> {
            Err(Error::SigningFailed)
        }
    }

    fn listener_origin(listener: &TcpListener) -> String {
        format!("http://{}", listener.local_addr().unwrap())
    }

    fn me_url(origin: &str) -> String {
        format!("{origin}/api/v1/me")
    }

    /// A loopback listener that must never be connected to.
    fn idle_listener() -> (TcpListener, String) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = listener_origin(&listener);
        (listener, origin)
    }

    /// An agent whose device key cannot sign, for requests to `origin`.
    fn unsigned_agent(origin: &str) -> ureq::Agent {
        let auth = Arc::new(DeviceAuth {
            signer: Arc::new(UnavailableKey),
            fingerprint: "a".repeat(64),
            audience: "https://api.example.test".into(),
            origin: url::Url::parse(origin).unwrap().origin(),
        });
        ureq::Agent::config_builder()
            .proxy(None)
            .middleware(move |request: Request<SendBody>, next: MiddlewareNext| {
                auth.send(request, next)
            })
            .build()
            .into()
    }

    fn refused_before_connecting(agent: &ureq::Agent, url: &str, listener: &TcpListener) -> Error {
        let error = agent.get(url).call().unwrap_err();
        assert_eq!(
            listener.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock,
            "{url}"
        );
        crate::route::blocking_failure(&error)
    }

    #[test]
    fn signing_failure_does_not_open_a_connection() {
        let (listener, origin) = idle_listener();
        let agent = unsigned_agent(&origin);
        let url = me_url(&origin);
        assert_eq!(
            refused_before_connecting(&agent, &url, &listener),
            Error::SigningFailed
        );
    }

    #[test]
    fn refuses_requests_to_another_origin_before_connecting() {
        let (listener, origin) = idle_listener();
        let agent = unsigned_agent("https://api.example.test");
        let url = me_url(&origin);
        assert_eq!(
            refused_before_connecting(&agent, &url, &listener),
            Error::InvalidRequest
        );
    }

    #[test]
    fn refuses_credentials_and_paths_outside_the_api_before_connecting() {
        let (listener, origin) = idle_listener();
        let agent = unsigned_agent(&origin);
        let address = listener.local_addr().unwrap();
        for url in [
            format!("http://ada@{address}/api/v1/me"),
            format!("{origin}/"),
            format!("{origin}/api/v2/me"),
            format!("{origin}/api/v1"),
        ] {
            assert_eq!(
                refused_before_connecting(&agent, &url, &listener),
                Error::InvalidRequest,
                "{url}"
            );
        }
    }

    #[test]
    fn signs_each_request_with_a_distinct_nonce() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = listener_origin(&listener);
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().unwrap();
                let mut bytes = Vec::new();
                while !bytes.ends_with(b"\r\n\r\n") {
                    let mut byte = [0; 1];
                    socket.read_exact(&mut byte).unwrap();
                    bytes.push(byte[0]);
                }
                requests.push(String::from_utf8(bytes).unwrap());
                socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .unwrap();
            }
            requests
        });
        let key = Arc::new(Key(SigningKey::from_slice(&[7; 32]).unwrap()));
        let auth = Arc::new(DeviceAuth {
            signer: key,
            fingerprint: "a".repeat(64),
            audience: "https://api.example.test".into(),
            origin: url::Url::parse(&origin).unwrap().origin(),
        });
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .proxy(None)
            .middleware(move |request: Request<SendBody>, next: MiddlewareNext| {
                auth.send(request, next)
            })
            .build()
            .into();
        for _ in 0..2 {
            agent.get(me_url(&origin)).call().unwrap();
        }
        let requests = server.join().unwrap();
        let jtis: Vec<_> = requests
            .iter()
            .map(|request| {
                let token = request
                    .lines()
                    .find_map(|line| line.strip_prefix("authorization: Bearer "))
                    .unwrap();
                let claims = token.split('.').nth(1).unwrap();
                let claims: serde_json::Value =
                    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(claims).unwrap()).unwrap();
                claims["jti"].as_str().unwrap().to_owned()
            })
            .collect();
        assert_ne!(jtis[0], jtis[1]);
    }

    #[test]
    fn a_socks_route_is_refused_until_it_is_gated() {
        let key = Arc::new(Key(SigningKey::from_slice(&[7; 32]).unwrap()));
        let certificate = device_token::certificate(key.as_ref()).unwrap();
        let proxy = subspace_client_route::Socks5::new(
            "127.0.0.1:1080".parse().unwrap(),
            "ada",
            "fixture-password",
        )
        .unwrap();
        let client = Client::with_device(
            "https://api.example.test",
            key,
            &certificate,
            "aud",
            Route::Socks5 { proxy, ca: None },
        );
        assert!(matches!(client, Err(Error::InvalidRequest)));
    }

    #[test]
    fn device_account_is_stable_for_certificate_and_changes_on_repair() {
        let key = Arc::new(Key(SigningKey::from_slice(&[7; 32]).unwrap()));
        let certificate = device_token::certificate(key.as_ref()).unwrap();
        let other = Arc::new(Key(SigningKey::from_slice(&[8; 32]).unwrap()));
        let other_certificate = device_token::certificate(other.as_ref()).unwrap();
        let route = Route::DirectVerified { ca: None };
        let first = Client::with_device(
            "https://api.example.test",
            key.clone(),
            &certificate,
            "aud",
            route.clone(),
        )
        .unwrap();
        let second = Client::with_device(
            "https://api.example.test",
            key,
            &certificate,
            "aud",
            route.clone(),
        )
        .unwrap();
        let replaced = Client::with_device(
            "https://api.example.test",
            other,
            &other_certificate,
            "aud",
            route,
        )
        .unwrap();
        assert_eq!(first.account_key(), second.account_key());
        assert_ne!(first.account_key(), replaced.account_key());
    }

    #[tokio::test]
    async fn device_client_reads_on_a_pinned_route() {
        let reply = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"userId\":\"person-1\",\"kind\":\"member\",\"displayName\":\"Ada\"}";
        let server =
            subspace_proxy_fixture::tls_destination_with_root("127.0.0.1", Some(reply)).await;
        let client = pinned_device(&server);
        let me = tokio::task::spawn_blocking(move || client.me())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(me.display_name, "Ada");
    }

    #[tokio::test]
    async fn only_the_revocation_problem_identifies_a_revoked_device() {
        for (body, expected) in [
            (b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}".as_slice(), Error::DeviceRevoked),
            (b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"about:blank\"}".as_slice(), Error::SignInNeeded),
        ] {
            let server = subspace_proxy_fixture::tls_destination_with_root("127.0.0.1", Some(body)).await;
            let client = pinned_device(&server);
            let result = tokio::task::spawn_blocking(move || client.me()).await.unwrap();
            assert!(matches!(result, Err(error) if error == expected));
        }
    }

    fn pinned_device(server: &subspace_proxy_fixture::TlsDestination) -> Client {
        let ca =
            subspace_client_route::PrivateCa::from_fingerprint(&server.ca_fingerprint).unwrap();
        let key = Arc::new(Key(SigningKey::from_slice(&[7; 32]).unwrap()));
        let certificate = device_token::certificate(key.as_ref()).unwrap();
        Client::with_device(
            &format!("https://{}", server.address),
            key,
            &certificate,
            "https://api.example.test",
            Route::DirectVerified { ca: Some(ca) },
        )
        .unwrap()
    }

    #[tokio::test]
    async fn a_proxy_refusal_asks_for_sign_in() {
        for body in [
            b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".as_slice(),
            b"HTTP/1.1 401 Unauthorized\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n<html>Sign in</html>".as_slice(),
            b"HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}".as_slice(),
            b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}".as_slice(),
        ] {
            let server = subspace_proxy_fixture::tls_destination_with_root("127.0.0.1", Some(body)).await;
            let client = pinned_device(&server);
            let result = tokio::task::spawn_blocking(move || client.me()).await.unwrap();
            assert!(matches!(result, Err(Error::SignInNeeded)));
        }
    }

    #[tokio::test]
    async fn a_revocation_without_a_problem_document_is_not_revocation() {
        let body = b"HTTP/1.1 401 Unauthorized\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}";
        let server =
            subspace_proxy_fixture::tls_destination_with_root("127.0.0.1", Some(body)).await;
        let client = pinned_device(&server);
        let result = tokio::task::spawn_blocking(move || client.me())
            .await
            .unwrap();
        assert!(matches!(result, Err(Error::SignInNeeded)));
    }

    #[tokio::test]
    async fn a_revoked_device_write_is_reported_as_revoked() {
        let body = b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}";
        let server =
            subspace_proxy_fixture::tls_destination_with_root("127.0.0.1", Some(body)).await;
        let ca =
            subspace_client_route::PrivateCa::from_fingerprint(&server.ca_fingerprint).unwrap();
        let key = Arc::new(Key(SigningKey::from_slice(&[7; 32]).unwrap()));
        let certificate = device_token::certificate(key.as_ref()).unwrap();
        let client = Client::with_device(
            &format!("https://{}", server.address),
            key,
            &certificate,
            "https://api.example.test",
            Route::DirectVerified { ca: Some(ca) },
        )
        .unwrap();
        let mut changes = crate::issue_writes::IssueChanges::default();
        changes.set(crate::issue_writes::IssueProperty::Title("Ship it".into()));
        let result = tokio::task::spawn_blocking(move || client.update_issue("SUB-1", 1, &changes))
            .await
            .unwrap();
        assert!(matches!(
            result,
            Err(crate::issue_writes::IssueSaveError::DeviceRevoked)
        ));
    }

    #[tokio::test]
    async fn the_update_stream_is_signed_and_reads_hints() {
        let reply = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nevent: ready\r\ndata: {}\r\n\r\nevent: issueChanged\r\ndata: {\"projectKey\":\"SUB\",\"issueId\":\"issue-1\",\"identifier\":\"SUB-1\",\"version\":2}\r\n\r\n";
        let server =
            subspace_proxy_fixture::tls_destination_stalling_with_root("127.0.0.1", reply).await;
        let client = pinned_device(&server);
        let mut updates = client.issue_updates(&["SUB".to_owned()]).await.unwrap();
        let IssueUpdate::Changed(hint) = updates.next().await.unwrap() else {
            panic!("expected an issue hint");
        };
        assert_eq!(hint.identifier, "SUB-1");
        assert_eq!(hint.version, 2);
        let requests = server.requests.lock().unwrap();
        let request = String::from_utf8_lossy(&requests[0]).to_ascii_lowercase();
        assert!(request.starts_with("get /api/v1/updates?project=sub "));
        assert!(request.contains("\r\nauthorization: bearer "));
    }

    #[tokio::test]
    async fn a_refused_stream_names_revocation_only_from_a_problem_document() {
        for (body, expected) in [
            (b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"urn:subspace:problem:device-revoked\"}".as_slice(), Error::DeviceRevoked),
            (b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/problem+json\r\nConnection: close\r\n\r\n{\"type\":\"about:blank\"}".as_slice(), Error::SignInNeeded),
        ] {
            let server = subspace_proxy_fixture::tls_destination_with_root("127.0.0.1", Some(body)).await;
            let client = pinned_device(&server);
            let result = client.issue_updates(&["SUB".to_owned()]).await;
            assert!(matches!(result, Err(error) if error == expected));
        }
    }
}
