//! Blocking one-shot reads. Run them in `cx.background_spawn`, never in
//! render. Requests never follow a redirect and carry the token only in the
//! `Authorization` header. An operator HTTPS origin can use the app-owned proxy.

use std::io::{self, BufReader, Read};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime};

use serde::de::DeserializeOwned;
use subspace_framework::core::Secret;
use ureq::Body;
use ureq::http::{Response, StatusCode};

use crate::crew::CrewDetail;
use crate::diff::{DiffFilePage, DiffTarget, V1Diff, V1DiffFilePage};
use crate::model::{FleetOverview, ShipDetail};
use crate::{Error, FleetAddress};

mod renewal;
pub(crate) use renewal::SessionRenewal;

/// Stargate ends its reads one second before its 20 s request deadline.
pub(crate) const READ_TIMEOUT: Duration = Duration::from_secs(20);
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// A fleet with many ships and crew stays far below this.
const MAX_JSON_BYTES: u64 = 8 * 1024 * 1024;
// Per project context: current, last outcome, five queued and eight recent
// tasks, each with a summary and progress.
const CREW_DETAIL_TASKS_PER_CONTEXT: u64 = 1 + 1 + 5 + 8;
const CREW_TASK_TEXT_FIELDS: u64 = 2;
const CREW_TASK_TEXT_CODE_POINTS: u64 = 64_000;
const JSON_BYTES_PER_CODE_POINT: u64 = 6;
const CREW_CONTEXT_TEXT_BYTES: u64 = CREW_DETAIL_TASKS_PER_CONTEXT
    * CREW_TASK_TEXT_FIELDS
    * CREW_TASK_TEXT_CODE_POINTS
    * JSON_BYTES_PER_CODE_POINT;
// Stargate v0.52.0: at most eight additional projects, plus the default context.
// https://github.com/aiconsultancy/stargate/blob/dd89f0b67211482cc9243fbac4691453fc532671/src/coordination/crew/input/project-options.ts#L27-L48
// https://github.com/aiconsultancy/stargate/blob/dd89f0b67211482cc9243fbac4691453fc532671/src/coordination/crew/workspace/projects.ts#L86-L96
const STARGATE_MAX_CREW_CONTEXTS: usize = 9;
// Stargate v0.52.0 caps a list at 1,000 files and 4 MiB of UTF-8 patches,
// and a file page at 1 MiB of patch or raw bytes. JSON escaping takes at
// most six bytes per input byte, more than base64's expansion. Allow for
// two 4,096-code-point paths per entry, scalar fields, the cursor and envelope.
const DIFF_LIST_FILES: u64 = 1_000;
const DIFF_LIST_PATCH_BYTES: u64 = 4 * 1024 * 1024;
const DIFF_FILE_PAGE_BYTES: u64 = 1024 * 1024;
const DIFF_PATH_CODE_POINTS: u64 = 4_096;
const DIFF_ENTRY_METADATA: u64 = 2 * DIFF_PATH_CODE_POINTS * JSON_BYTES_PER_CODE_POINT + 1024;
const DIFF_ENVELOPE_BYTES: u64 = 64 * 1024;
const MAX_DIFF_BYTES: u64 = DIFF_LIST_PATCH_BYTES * JSON_BYTES_PER_CODE_POINT
    + DIFF_LIST_FILES * DIFF_ENTRY_METADATA
    + DIFF_ENVELOPE_BYTES;
const MAX_FILE_BYTES: u64 =
    DIFF_FILE_PAGE_BYTES * JSON_BYTES_PER_CODE_POINT + DIFF_ENTRY_METADATA + DIFF_ENVELOPE_BYTES;
pub(crate) const USER_AGENT: &str = concat!("Subspace/", env!("CARGO_PKG_VERSION"));

/// The crew route's JSON byte limit for a given roster context count.
pub fn crew_detail_json_limit(roster_contexts: usize) -> u64 {
    // Round up to leave room for metadata and the JSON envelope.
    (CREW_CONTEXT_TEXT_BYTES * roster_contexts.clamp(1, STARGATE_MAX_CREW_CONTEXTS) as u64)
        .next_power_of_two()
}

/// A fleet's address and the token saved for it. Deliberately has no
/// `Debug` that could print the token.
#[derive(Clone)]
pub struct FleetClient {
    address: FleetAddress,
    token: Option<Secret>,
    session: Option<(Option<u64>, SystemTime)>,
    renewal: Option<(SessionRenewal, u64)>,
}

impl FleetClient {
    /// A client for `address` with `token`. The token is only ever sent
    /// to `address`.
    pub fn new(address: FleetAddress, token: Secret) -> Self {
        Self {
            address,
            token: Some(token),
            session: None,
            renewal: None,
        }
    }

    pub(crate) fn via_headscale(address: FleetAddress) -> Self {
        Self {
            address,
            token: None,
            session: None,
            renewal: None,
        }
    }

    pub(crate) fn with_session(
        address: FleetAddress,
        token: Secret,
        account: Option<u64>,
        expires: SystemTime,
    ) -> Self {
        let mut client = Self::new(address, token);
        client.session = Some((account, expires));
        client
    }

    pub fn address(&self) -> &FleetAddress {
        &self.address
    }

    pub(crate) fn token(&self) -> Option<&Secret> {
        self.token.as_ref()
    }

    pub(crate) fn authorization(&self) -> Result<Option<&Secret>, Error> {
        if self.session.is_some_and(|(account, expires)| {
            account != subspace_api_client::signed_in_generation() || SystemTime::now() >= expires
        }) {
            return Err(Error::TokenRefused);
        }
        Ok(self.token())
    }

    pub(crate) fn session_expiry(&self) -> Option<SystemTime> {
        self.session.map(|(_, expires)| expires)
    }

    pub(crate) fn same_session_scope(&self, next: &Self) -> bool {
        self.address == next.address
            && matches!((self.session, next.session), (Some((account, _)), Some((next, _))) if account == next)
    }

    /// `GET /api/v1/fleet`: the fleet, its rear admiral, ships and host.
    pub fn fleet(&self) -> Result<FleetOverview, Error> {
        self.get(&["fleet"], MAX_JSON_BYTES, Error::InvalidResponse)
    }

    /// `GET /api/v1/ships/{id}`: one ship with its crew and their work.
    pub fn ship(&self, id: &str) -> Result<ShipDetail, Error> {
        self.get(&["ships", id], MAX_JSON_BYTES, Error::InvalidResponse)
    }

    /// `GET /api/v1/ships/{ship}/crew/{member}`. Run in the background.
    /// Give the member's context count from the most recent roster to size
    /// the read. A partial roster only gives a lower bound, so an over-limit
    /// read can retry once at the pinned gateway's maximum. `NotFound` can
    /// mean an absent member or an older gateway.
    pub fn crew(
        &self,
        ship: &str,
        member: &str,
        roster_contexts: usize,
        roster_partial: bool,
    ) -> Result<CrewDetail, Error> {
        let route = ["ships", ship, "crew", member];
        let limit = crew_detail_json_limit(roster_contexts);
        let maximum = crew_detail_json_limit(STARGATE_MAX_CREW_CONTEXTS);
        let limit_error = if limit == maximum {
            Error::CrewDetailTooLarge
        } else {
            Error::CrewDetailOverRosterLimit
        };
        let read = |limit, limit_error| {
            self.get::<CrewDetail>(&route, limit, limit_error)?
                .confirm_read(ship, member, limit)
        };
        match read(limit, limit_error) {
            Err(Error::CrewDetailOverRosterLimit) if roster_partial => {
                read(maximum, Error::CrewDetailTooLarge)
            }
            result => result,
        }
    }

    /// Read one page of changed files. `None` means the route is unavailable.
    pub fn diff(
        &self,
        target: DiffTarget<'_>,
        cursor: Option<&str>,
    ) -> Result<Option<V1Diff>, Error> {
        let url = target.list_url(self.address(), cursor)?;
        match self.diff_json(&url, MAX_DIFF_BYTES) {
            Ok(page) => Ok(Some(page)),
            Err(Error::NotFound) if cursor.is_none() => Ok(None),
            Err(Error::NotFound | Error::UnexpectedStatus(409)) => Err(Error::StaleDiff),
            Err(error) => Err(error),
        }
    }

    /// Read one page of a file. Unlike a list-route 404, a file-route 404
    /// can mean that the requested path does not exist.
    pub fn diff_file(
        &self,
        target: DiffTarget<'_>,
        request: DiffFilePage<'_>,
    ) -> Result<V1DiffFilePage, Error> {
        let url = target.file_url(self.address(), request)?;
        self.diff_json(&url, MAX_FILE_BYTES)
            .map_err(|error| match error {
                Error::UnexpectedStatus(409) => Error::StaleDiff,
                other => other,
            })
    }

    fn get<T: DeserializeOwned>(
        &self,
        segments: &[&str],
        limit: u64,
        limit_error: Error,
    ) -> Result<T, Error> {
        let url = self.address.url(segments)?;
        self.get_json(&url, limit, limit_error)
    }

    pub(crate) fn get_json<T: DeserializeOwned>(
        &self,
        url: &url::Url,
        limit: u64,
        limit_error: Error,
    ) -> Result<T, Error> {
        let mut request = agent(url)?
            .get(url.as_str())
            .header("Accept", "application/json")
            .header("Cache-Control", "no-store");
        if let Some(token) = self.authorization()? {
            request = request.header("Authorization", format!("Bearer {}", token.expose()));
        }
        let mut response = check_status(request.call().map_err(|_| Error::Unreachable)?)?;
        let reader = response.body_mut().with_config().limit(limit).reader();
        read_json(reader, limit_error)
    }
}

fn read_json<T: DeserializeOwned>(reader: impl Read, limit_error: Error) -> Result<T, Error> {
    serde_json::from_reader(BufReader::new(reader)).map_err(|error| {
        match ureq::Error::from(io::Error::from(error)) {
            ureq::Error::Timeout(_) => Error::Unreachable,
            ureq::Error::Io(error) if error.kind() == io::ErrorKind::TimedOut => Error::Unreachable,
            ureq::Error::BodyExceedsLimit(_) => limit_error,
            _ => Error::InvalidResponse,
        }
    })
}

fn agent(url: &url::Url) -> Result<&'static ureq::Agent, Error> {
    static DIRECT: OnceLock<ureq::Agent> = OnceLock::new();
    static PRIVATE: OnceLock<ureq::Agent> = OnceLock::new();
    if !crate::operator_network::fleet_url_allowed(url) {
        return Err(Error::Unreachable);
    }
    if let Some(proxy) = crate::operator_proxy(url) {
        let proxy = proxy.blocking()?;
        Ok(PRIVATE.get_or_init(|| make_agent(Some(proxy))))
    } else {
        Ok(DIRECT.get_or_init(|| make_agent(None)))
    }
}

fn make_agent(proxy: Option<ureq::Proxy>) -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(proxy)
        .http_status_as_error(false)
        .max_redirects(0)
        .max_redirects_will_error(false)
        .timeout_connect(Some(CONNECT_TIMEOUT))
        .timeout_global(Some(READ_TIMEOUT))
        .user_agent(USER_AGENT)
        .tls_config(
            subspace_framework::core::http::agent()
                .config()
                .tls_config()
                .clone(),
        )
        .build()
        .into()
}

/// The meaning of a Fleet API status, the same for reads and the stream.
pub(crate) fn status_error(status: u16, retry_after: Option<u64>) -> Option<Error> {
    match status {
        200 => None,
        401 => Some(Error::TokenRefused),
        403 => Some(Error::Forbidden),
        404 | 405 => Some(Error::NotFound),
        429 | 503 => Some(Error::Busy(retry_after)),
        other => Some(Error::UnexpectedStatus(other)),
    }
}

/// `Retry-After` in whole seconds, when given as a number.
pub(crate) fn retry_after(value: Option<&str>) -> Option<u64> {
    value.and_then(|value| value.trim().parse::<u64>().ok())
}

fn check_status(response: Response<Body>) -> Result<Response<Body>, Error> {
    let wait = retry_after(
        response
            .headers()
            .get("retry-after")
            .and_then(|value| value.to_str().ok()),
    );
    match status_error(response.status().as_u16(), wait) {
        None if response.status() == StatusCode::OK => Ok(response),
        None => Err(Error::UnexpectedStatus(response.status().as_u16())),
        Some(error) => Err(error),
    }
}

#[cfg(test)]
mod tests {
    use std::io;

    use super::{
        CREW_DETAIL_TASKS_PER_CONTEXT, CREW_TASK_TEXT_CODE_POINTS, CREW_TASK_TEXT_FIELDS,
        JSON_BYTES_PER_CODE_POINT, MAX_JSON_BYTES, STARGATE_MAX_CREW_CONTEXTS,
        crew_detail_json_limit, read_json, retry_after, status_error,
    };
    use crate::Error;

    struct BrokenBody(Option<io::Error>);

    impl io::Read for BrokenBody {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            self.0.take().map_or(Ok(0), Err)
        }
    }

    #[test]
    fn crew_detail_cap_covers_every_roster_context_with_headroom() {
        let bound = CREW_DETAIL_TASKS_PER_CONTEXT
            * CREW_TASK_TEXT_FIELDS
            * CREW_TASK_TEXT_CODE_POINTS
            * JSON_BYTES_PER_CODE_POINT;
        assert_eq!(bound, 11_520_000);
        for (contexts, mib) in [(0, 16), (1, 16), (2, 32), (3, 64), (8, 128), (9, 128)] {
            assert_eq!(
                crew_detail_json_limit(contexts),
                (bound * contexts.max(1) as u64).next_power_of_two()
            );
            assert_eq!(crew_detail_json_limit(contexts), mib * 1024 * 1024);
        }
        assert_eq!(crew_detail_json_limit(usize::MAX), 128 << 20);
        assert_eq!(STARGATE_MAX_CREW_CONTEXTS, 9);
        assert_eq!(MAX_JSON_BYTES, 8 * 1024 * 1024);
    }

    #[test]
    fn statuses_keep_their_meaning() {
        assert_eq!(status_error(200, None), None);
        assert_eq!(status_error(401, None), Some(Error::TokenRefused));
        assert_eq!(status_error(403, None), Some(Error::Forbidden));
        assert_eq!(status_error(404, None), Some(Error::NotFound));
        assert_eq!(status_error(503, Some(4)), Some(Error::Busy(Some(4))));
        assert_eq!(status_error(302, None), Some(Error::UnexpectedStatus(302)));
        assert_eq!(retry_after(Some(" 7 ")), Some(7));
        assert_eq!(retry_after(Some("Wed, 21 Oct 2015 07:28:00 GMT")), None);
    }

    #[test]
    fn body_timeouts_are_unreachable_but_oversized_or_malformed_bodies_are_invalid() {
        for (error, expected) in [
            (
                ureq::Error::Timeout(ureq::Timeout::RecvBody).into_io(),
                Error::Unreachable,
            ),
            (io::ErrorKind::TimedOut.into(), Error::Unreachable),
            (
                ureq::Error::BodyExceedsLimit(1).into_io(),
                Error::CrewDetailOverRosterLimit,
            ),
        ] {
            assert_eq!(
                read_json::<serde_json::Value>(
                    BrokenBody(Some(error)),
                    Error::CrewDetailOverRosterLimit
                ),
                Err(expected)
            );
        }
        assert_eq!(
            read_json::<serde_json::Value>(&b"{"[..], Error::InvalidResponse),
            Err(Error::InvalidResponse)
        );
    }
}
