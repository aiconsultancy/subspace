//! A cancellable HTTP stream for issue, decision and document hints.
mod backoff;
mod follow;
mod protocol;

pub(crate) use backoff::{Backoff, STABLE};
pub use follow::Updates;
pub(crate) use follow::{News, follow_updates};
pub(crate) use protocol::Record;
pub use protocol::{DecisionAction, DecisionChanged, DocumentChanged, IssueChanged};

use crate::{Client, Error, Features, NativeLease, features, fixture, native, pacing, transport};
use protocol::Records;
use reqwest::{
    StatusCode,
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue},
    redirect::Policy,
};
use rustls_platform_verifier::BuilderVerifierExt as _;
use std::{collections::BTreeSet, sync::Arc, time::Duration};
use subspace_client_route::Route;
use url::Url;

const MEDIA_TYPE: &str = "text/event-stream";
pub(crate) const MAX_PROJECTS: usize = 64;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const IDLE_TIMEOUT: Duration = Duration::from_secs(40);
/// A stream must confirm it is ready within this time. Tests hold a
/// connected stream before sending `ready` while they check what the hub
/// does meanwhile, so they get the same limit: a shorter one dropped the
/// stream under them on a busy machine.
const READY_TIMEOUT: Duration = Duration::from_secs(15);
/// How long after an API refused the person's own stream it is asked again:
/// an older one does until it is replaced.
pub const ASK_AGAIN: Duration = Duration::from_secs(300);

/// Failures carry no URLs, credentials or response text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum LiveError {
    #[error(
        "{} has no issue update stream or a project is unavailable.",
        crate::backend::service_name()
    )]
    Unavailable,
    #[error("{} refused the issue update stream.", crate::backend::service_name())]
    Refused,
    #[error("The issue update stream could not be reached.")]
    Network,
    /// The private network's proxy refused this route; the stream stops
    /// until the host builds a client on a new one.
    #[error("The private network refused the issue update stream.")]
    ProxyRefused,
    /// The private network's proxy will never carry this stream, such as a
    /// destination its rules forbid; it stops, and the route stays usable.
    #[error("The private network does not carry the issue update stream.")]
    NotCarried,
    #[error("The issue update stream sent an invalid message.")]
    Protocol,
    #[error("The issue update stream closed.")]
    Closed,
    /// NETT: 429 or 503, with the server's wait in whole seconds when it
    /// gave one.
    #[error(
        "{} is busy; the issue update stream will try again.",
        crate::backend::service_name()
    )]
    Busy(Option<u64>),
    /// NETT: 401, the bearer was refused.
    #[error("The issue update stream needs a fresh sign-in.")]
    Unauthorized,
    /// NETT: 403, the person no longer has access to what was followed.
    #[error("The issue update stream was refused access.")]
    Forbidden,
}

impl LiveError {
    pub(crate) fn server_wait(self) -> Duration {
        match self {
            Self::Busy(Some(seconds)) => crate::nett::flow::pause(0, Some(seconds), 0.0),
            _ => Duration::ZERO,
        }
    }
}

/// The update stream's HTTP client, on the route its API client was built with.
pub(crate) enum Http {
    Direct(reqwest::Client),
    Socks5(crate::route::stream::Stream),
}

pub(crate) fn http_client(client: &Client) -> Result<Http, LiveError> {
    if let Route::Socks5 { proxy, ca } = &client.route {
        return crate::route::stream::Stream::new(proxy.clone(), ca.as_ref()).map(Http::Socks5);
    }
    if let Route::DirectVerified { ca } = &client.route {
        let tls = subspace_client_route::tls::client_config(ca.as_ref())
            .map_err(|_| LiveError::Network)?;
        return http_builder(tls)
            .build()
            .map(Http::Direct)
            .map_err(|_| LiveError::Network);
    }
    let proxy = (client.native_lease.is_some() && client.backend == crate::Backend::Subspace)
        .then(crate::embedded_proxy::streaming)
        .flatten();
    http_client_with_proxy(proxy).map(Http::Direct)
}

pub(crate) fn http_client_with_proxy(
    proxy: Option<reqwest::Proxy>,
) -> Result<reqwest::Client, LiveError> {
    let ca = proxy.as_ref().and_then(|_| crate::embedded_proxy::ca());
    let mut builder = http_builder(tls(ca)?);
    if let Some(proxy) = proxy {
        builder = builder.proxy(proxy);
    }
    builder.build().map_err(|_| LiveError::Network)
}

fn http_builder(tls: rustls::ClientConfig) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent(transport::USER_AGENT)
        .redirect(Policy::none())
        .no_proxy()
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(IDLE_TIMEOUT)
        .tls_backend_preconfigured(tls)
}

/// Desktop's trust: its private CA alone, or system trust.
fn tls(
    ca: Option<rustls::pki_types::CertificateDer<'static>>,
) -> Result<rustls::ClientConfig, LiveError> {
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let tls = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| LiveError::Network)?;
    let tls = if let Some(ca) = ca {
        let mut roots = rustls::RootCertStore::empty();
        roots.add(ca).map_err(|_| LiveError::Network)?;
        tls.with_root_certificates(roots)
    } else {
        tls.with_platform_verifier()
            .map_err(|_| LiveError::Network)?
    }
    .with_no_client_auth();
    Ok(tls)
}

impl Http {
    async fn get(&self, url: Url, headers: HeaderMap) -> Result<Response, LiveError> {
        match self {
            Self::Direct(http) => http
                .get(url)
                .headers(headers)
                .send()
                .await
                .map(Response::Direct)
                .map_err(|_| LiveError::Network),
            Self::Socks5(stream) => stream
                .get(&url, headers, (CONNECT_TIMEOUT, IDLE_TIMEOUT))
                .await
                .map(Response::Socks5),
        }
    }
}

enum Response {
    Direct(reqwest::Response),
    Socks5(hyper::Response<crate::route::stream::Body>),
}

impl Response {
    fn status(&self) -> StatusCode {
        match self {
            Self::Direct(response) => response.status(),
            Self::Socks5(response) => response.status(),
        }
    }

    fn headers(&self) -> &HeaderMap {
        match self {
            Self::Direct(response) => response.headers(),
            Self::Socks5(response) => response.headers(),
        }
    }
}

async fn chunk(response: &mut Response) -> Result<Option<hyper::body::Bytes>, LiveError> {
    match response {
        Response::Direct(response) => response.chunk().await.map_err(|_| LiveError::Network),
        Response::Socks5(response) => response.body_mut().chunk().await,
    }
}

/// Opens the stream of `projects`. Without any, it is the person's own
/// stream: their access, and the badge counts an API that has them announces.
pub(crate) async fn connect(
    http: &Http,
    client: &Client,
    projects: &BTreeSet<String>,
) -> Result<EventStream, LiveError> {
    if (projects.is_empty() && client.backend == crate::Backend::Nett)
        || projects.len() > MAX_PROJECTS
    {
        return Err(LiveError::Refused);
    }
    let query: Vec<_> = if projects.is_empty() {
        vec![("badges".to_owned(), "true".to_owned())]
    } else {
        projects
            .iter()
            .map(|key| ("project".to_owned(), key.clone()))
            .collect()
    };
    let url =
        transport::endpoint(&client.base, &["updates"], &query).map_err(|_| LiveError::Refused)?;
    pacing::wait_async(&url).await;
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static(MEDIA_TYPE));
    if client.backend == crate::Backend::Nett {
        // NETT serves the same stream; project keys are its team keys, which
        // are unique only inside the organisation the header names.
        let org = client.org.as_deref().ok_or(LiveError::Refused)?;
        headers.insert(
            "x-org-id",
            HeaderValue::from_str(org).map_err(|_| LiveError::Network)?,
        );
    }
    if let Some(NativeLease(generation)) = client.native_lease {
        headers.insert(
            AUTHORIZATION,
            private_bearer(url.clone(), generation).await?,
        );
    } else if let Some(jwt) = &client.access_jwt {
        fixture::loopback_url(client.base.as_str()).map_err(|_| LiveError::Refused)?;
        let mut value = HeaderValue::from_str(&format!("Bearer {}", jwt.expose()))
            .map_err(|_| LiveError::Refused)?;
        value.set_sensitive(true);
        headers.insert(AUTHORIZATION, value);
    }
    let response = http.get(url, headers).await?;
    if client.account_changed() {
        return Err(LiveError::Refused);
    }
    client.features.heed(response.status());
    check_response(&response, client.backend == crate::Backend::Nett)?;
    Ok(EventStream {
        features: client.features.clone(),
        watch: None,
        response,
        records: Records::default(),
    })
}

async fn private_bearer(url: url::Url, lease: Option<u64>) -> Result<HeaderValue, LiveError> {
    let uri = url.as_str().parse().map_err(|_| LiveError::Refused)?;
    tokio::task::spawn_blocking(move || native::bearer(&uri, lease))
        .await
        .map_err(|_| LiveError::Network)?
        .map_err(|err| match err {
            Error::Network => LiveError::Network,
            _ => LiveError::Refused,
        })?
        .ok_or(LiveError::Refused)
}

/// Subspace API's refusals keep their meaning; NETT's also say why, so the
/// hub can wait as asked, renew the bearer or check access again.
fn check_response(response: &Response, nett: bool) -> Result<(), LiveError> {
    match response.status() {
        StatusCode::OK => {}
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED => {
            return Err(LiveError::Unavailable);
        }
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE if nett => {
            let wait = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.trim().parse::<u64>().ok());
            return Err(LiveError::Busy(wait));
        }
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE => {
            return Err(LiveError::Network);
        }
        StatusCode::UNAUTHORIZED if nett => return Err(LiveError::Unauthorized),
        StatusCode::FORBIDDEN if nett => return Err(LiveError::Forbidden),
        _ => return Err(LiveError::Refused),
    }
    let mime = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next());
    if mime.is_some_and(|value| value.trim().eq_ignore_ascii_case(MEDIA_TYPE)) {
        Ok(())
    } else {
        Err(LiveError::Refused)
    }
}

pub(crate) struct EventStream {
    features: Features,
    /// From `ready` on, when the stream has begun to tell of changes.
    watch: Option<features::Watch>,
    response: Response,
    records: Records,
}

impl EventStream {
    /// Waits until the stream is open; true when it also announces badges.
    pub(crate) async fn ready(&mut self) -> Result<bool, LiveError> {
        tokio::time::timeout(READY_TIMEOUT, async {
            loop {
                match self.next().await? {
                    Record::Ready { badges } => return Ok(badges),
                    Record::Changed(_)
                    | Record::DecisionChanged(_)
                    | Record::DocumentChanged(_)
                    | Record::ChannelStatusChanged(_) => {
                        return Err(LiveError::Protocol);
                    }
                    Record::AccessChanged | Record::NotificationsChanged | Record::Other => {}
                }
            }
        })
        .await
        .map_err(|_| LiveError::Protocol)?
    }

    pub(crate) async fn next(&mut self) -> Result<Record, LiveError> {
        while self.records.ready.is_empty() {
            let chunk = chunk(&mut self.response).await?.ok_or(LiveError::Closed)?;
            self.records.push(&chunk)?;
        }
        let record = self.records.ready.pop_front().ok_or(LiveError::Protocol)?;
        match record {
            Record::Ready { .. } => self.watch = Some(self.features.watch()),
            Record::AccessChanged => self.features.retire(),
            _ => {}
        }
        Ok(record)
    }
}

#[cfg(test)]
mod tests {
    use super::{Duration, LiveError};

    #[test]
    fn server_wait_is_zero_without_a_hint_and_capped_at_five_minutes() {
        assert_eq!(LiveError::Network.server_wait(), Duration::ZERO);
        assert_eq!(LiveError::Busy(None).server_wait(), Duration::ZERO);
        assert_eq!(
            LiveError::Busy(Some(17)).server_wait(),
            Duration::from_secs(17)
        );
        assert_eq!(
            LiveError::Busy(Some(600)).server_wait(),
            Duration::from_secs(300)
        );
    }

    #[test]
    fn the_default_build_names_subspace_api_as_before() {
        assert_eq!(
            LiveError::Unavailable.to_string(),
            "Subspace API has no issue update stream or a project is unavailable."
        );
        assert_eq!(
            LiveError::Refused.to_string(),
            "Subspace API refused the issue update stream."
        );
    }
}
