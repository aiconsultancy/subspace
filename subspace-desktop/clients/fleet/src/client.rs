//! Blocking one-shot reads. Run them in `cx.background_spawn`, never in
//! render. Requests never follow a redirect and carry the token only in the
//! `Authorization` header. An operator HTTPS origin can use the app-owned proxy.

use std::sync::OnceLock;
use std::time::Duration;

use serde::de::DeserializeOwned;
use subspace_framework::core::Secret;
use ureq::Body;
use ureq::http::{Response, StatusCode};

use crate::crew::CrewDetail;
use crate::model::{FleetOverview, ShipDetail};
use crate::{Error, FleetAddress};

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
}

impl FleetClient {
    /// A client for `address` with `token`. The token is only ever sent
    /// to `address`.
    pub fn new(address: FleetAddress, token: Secret) -> Self {
        Self {
            address,
            token: Some(token),
        }
    }

    pub(crate) fn via_headscale(address: FleetAddress) -> Self {
        Self {
            address,
            token: None,
        }
    }

    pub fn address(&self) -> &FleetAddress {
        &self.address
    }

    pub(crate) fn token(&self) -> Option<&Secret> {
        self.token.as_ref()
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

    fn get<T: DeserializeOwned>(
        &self,
        segments: &[&str],
        limit: u64,
        limit_error: Error,
    ) -> Result<T, Error> {
        let url = self.address.url(segments)?;
        let mut request = agent(&url)?
            .get(url.as_str())
            .header("Accept", "application/json");
        if let Some(token) = &self.token {
            request = request.header("Authorization", format!("Bearer {}", token.expose()));
        }
        let response = request.call().map_err(|_| Error::Unreachable)?;
        read_json(check_status(response)?, limit, limit_error)
    }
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

fn read_json<T: DeserializeOwned>(
    mut response: Response<Body>,
    limit: u64,
    limit_error: Error,
) -> Result<T, Error> {
    let text = response
        .body_mut()
        .with_config()
        .limit(limit)
        .read_to_vec()
        .map_err(|error| match error {
            ureq::Error::BodyExceedsLimit(_) => limit_error,
            _ => Error::InvalidResponse,
        })?;
    serde_json::from_slice(&text).map_err(|_| Error::InvalidResponse)
}

#[cfg(test)]
mod tests {
    use super::{
        CREW_DETAIL_TASKS_PER_CONTEXT, CREW_TASK_TEXT_CODE_POINTS, CREW_TASK_TEXT_FIELDS,
        JSON_BYTES_PER_CODE_POINT, MAX_JSON_BYTES, STARGATE_MAX_CREW_CONTEXTS,
        crew_detail_json_limit, retry_after, status_error,
    };
    use crate::Error;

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
}
