//! Short-lived Stargate read sessions, issued to the signed-in Subspace account.

use std::time::{Duration, Instant, SystemTime};

use gpui_kit::{AppContext as _, Context, Task};
use subspace_api_client::{Backend, Client, Error, StargateSession, signed_in_generation};
use subspace_framework::core::Secret;
use url::Url;

use super::{FleetApi, FleetInfo};
use crate::client::SessionRenewal;
use crate::directory::{self, FleetRecord, FleetState, SharedFleet, address_of};
use crate::{FleetAddress, FleetClient};

mod guard;
pub(super) use guard::track_account;

const MAX_LIFETIME: Duration = Duration::from_secs(300);
const REFRESH_EARLY: Duration = Duration::from_secs(60);
const RECHECK: Duration = Duration::from_secs(30);
const RETRY_TRANSIENT: Duration = Duration::from_secs(10);
const WAKE_CHECK: Duration = Duration::from_secs(5);

#[derive(PartialEq, Eq)]
pub(super) enum Access {
    Checking,
    Direct,
    Unknown,
    Transient,
    Managed(Option<Session>),
}

#[derive(PartialEq, Eq)]
pub(super) struct Session {
    address: FleetAddress,
    token: Secret,
    account: Option<u64>,
    expires: SystemTime,
}

pub(super) struct Read {
    pub(super) access: Access,
    origin: Option<FleetAddress>,
    renewal: SessionRenewal,
    _task: Task<()>,
}

impl Drop for Read {
    fn drop(&mut self) {
        self.renewal.clear();
    }
}

impl Read {
    fn managed(&self) -> bool {
        self.origin.is_some() || matches!(self.access, Access::Managed(_))
    }
}

impl Access {
    pub(super) fn client(&self) -> Result<FleetClient, FleetState> {
        match self {
            Self::Checking | Self::Unknown | Self::Transient => Err(FleetState::Checking),
            Self::Managed(Some(session)) => session.client(),
            _ => Err(FleetState::ManagedUnavailable),
        }
    }

    fn recheck_after(&self) -> Duration {
        match self {
            Self::Managed(Some(session)) => session
                .expires
                .duration_since(SystemTime::now())
                .unwrap_or_default()
                .saturating_sub(REFRESH_EARLY)
                .max(Duration::from_secs(1)),
            Self::Direct => MAX_LIFETIME,
            Self::Transient => RETRY_TRANSIENT,
            _ => RECHECK,
        }
    }

    fn same_scope(&self, next: &Self) -> bool {
        matches!((self, next), (Self::Managed(Some(old)), Self::Managed(Some(new)))
            if old.address == new.address && old.account == new.account)
    }
}

impl Session {
    fn issued(registered: &str, issued: StargateSession, started: SystemTime) -> Option<Self> {
        let (origin, token, lifetime) = issued.into_parts();
        if origin != registered || !canonical_origin(&origin) {
            return None;
        }
        let expires = started + lifetime.min(MAX_LIFETIME);
        if expires <= SystemTime::now()
            || crate::tokens::clean_token(&token).ok()? != token.expose()
        {
            return None;
        }
        Some(Self {
            address: FleetAddress::parse(&origin).ok()?,
            token,
            expires,
            account: signed_in_generation(),
        })
    }

    fn client(&self) -> Result<FleetClient, FleetState> {
        let client = FleetClient::with_session(
            self.address.clone(),
            self.token.clone(),
            self.account,
            self.expires,
        );
        client
            .authorization()
            .map_err(|_| FleetState::ManagedUnavailable)?;
        Ok(client)
    }
}

fn canonical_origin(origin: &str) -> bool {
    Url::parse(origin)
        .is_ok_and(|url| url.scheme() == "https" && url.origin().ascii_serialization() == origin)
}

fn read_access(fleet: &str) -> (Access, Option<FleetAddress>) {
    let account = signed_in_generation();
    let Ok(client) = Client::new() else {
        return (Access::Unknown, None);
    };
    let mut registered = None;
    let access = match client.stargate_read_origin(fleet) {
        Ok(Some(origin)) => {
            if !canonical_origin(&origin) {
                return (Access::Managed(None), None);
            }
            registered = FleetAddress::parse(&origin).ok();
            let started = SystemTime::now();
            match client.stargate_read_session(fleet) {
                Ok(issued) => Access::Managed(Session::issued(&origin, issued, started)),
                Err(error) if transient(error) => Access::Transient,
                Err(_) => Access::Managed(None),
            }
        }
        Ok(None) => Access::Direct,
        Err(error) if transient(error) => Access::Transient,
        Err(_) => Access::Unknown,
    };
    if account == signed_in_generation() && !client.account_changed() {
        (access, registered)
    } else {
        (Access::Unknown, None)
    }
}

fn transient(error: Error) -> bool {
    error.is_unreachable() || matches!(error, Error::UnexpectedStatus(408 | 429 | 500..=599))
}

impl FleetApi {
    /// A ready client for one-shot reads with the fleet's current session
    /// or saved token. Run its calls in the background.
    pub fn client(&self, fleet: &str) -> Result<FleetClient, FleetState> {
        let record = self.record(fleet).ok_or(FleetState::NotConfigured)?;
        if let Some(read) = self.reads.sessions.get(fleet) {
            if read.access == Access::Direct
                && let Ok(address) = address_of(record)
                && directory::headscale_managed(&address)
            {
                return Ok(FleetClient::via_headscale(address));
            }
            return read
                .access
                .client()
                .map(|client| read.renewal.client(client));
        }
        directory::ready_client(record, self.token_load(fleet))
    }

    pub(super) fn managed(&self, record: &FleetRecord) -> bool {
        self.reads
            .sessions
            .get(&record.id)
            .is_some_and(Read::managed)
    }

    /// Connections and their credentials for the built-in Fleet Console.
    pub fn shared_fleets(&self) -> Vec<SharedFleet> {
        self.fleets
            .iter()
            .map(|record| {
                let origin = self
                    .reads
                    .sessions
                    .get(&record.id)
                    .and_then(|read| read.origin.as_ref());
                directory::shared_fleet(
                    record,
                    self.client(&record.id),
                    self.managed(record),
                    origin,
                    self.connection_revision(&record.id),
                )
            })
            .collect()
    }

    pub(super) fn info(&self, record: &FleetRecord) -> FleetInfo {
        let link = self.feeds.get(&record.id).map(|followed| followed.link);
        let client = self.client(&record.id);
        FleetInfo {
            address: client
                .as_ref()
                .map(|client| client.address().clone())
                .ok()
                .or_else(|| address_of(record).ok()),
            state: directory::state_of(client, link),
            managed: !self.permits_saved_access(record),
            record: record.clone(),
        }
    }

    pub(super) fn sync_sessions(&mut self, fleets: &[FleetRecord], cx: &mut Context<Self>) {
        self.reads
            .sessions
            .retain(|id, _| fleets.iter().any(|fleet| &fleet.id == id));
        if self.catalogue.is_some() && subspace_api_client::backend() == Backend::Subspace {
            for fleet in fleets {
                self.reads
                    .sessions
                    .entry(fleet.id.clone())
                    .or_insert_with(|| watch(fleet.id.clone(), cx));
            }
        }
        self.remember_recorded_assigned_addresses(fleets);
    }

    fn apply_session(
        &mut self,
        id: &str,
        mut access: Access,
        origin: Option<FleetAddress>,
        cx: &mut Context<Self>,
    ) {
        let Some(read) = self.reads.sessions.get_mut(id) else {
            return;
        };
        let changed_origin = origin.is_some() && origin != read.origin;
        if !changed_origin
            && access == Access::Transient
            && matches!(&read.access, Access::Managed(Some(session)) if session.client().is_ok())
        {
            return;
        }
        if changed_origin {
            read.origin = origin;
        }
        if (read.origin.is_some() || matches!(read.access, Access::Managed(_)))
            && !matches!(access, Access::Managed(_))
        {
            access = Access::Managed(None);
        }
        if !changed_origin && read.access == access {
            return;
        }
        let scope_changed = changed_origin || !read.access.same_scope(&access);
        if scope_changed {
            read.renewal.clear();
            read.renewal = SessionRenewal::default();
        }
        let revision = self.directory_revision.wrapping_add(1);
        if let Access::Managed(Some(session)) = &access
            && let Ok(client) = session.client()
        {
            read.renewal.publish(revision, client);
        }
        read.access = access;
        if scope_changed {
            self.connection_revisions.insert(id.to_owned(), revision);
        }
        self.remember_managed_endpoints(id);
        self.changed(cx);
    }
}

fn watch(fleet: String, cx: &mut Context<FleetApi>) -> Read {
    let task = cx.spawn(async move |this, cx| {
        loop {
            let id = fleet.clone();
            let (access, origin) = cx.background_spawn(async move { read_access(&id) }).await;
            let next = access.recheck_after();
            if this
                .update(cx, |this, cx| {
                    this.apply_session(&fleet, access, origin, cx)
                })
                .is_err()
            {
                break;
            }
            let uptime = Instant::now();
            let wall_time = SystemTime::now();
            loop {
                let elapsed = uptime
                    .elapsed()
                    .max(wall_time.elapsed().unwrap_or_default());
                let remaining = next.saturating_sub(elapsed);
                if remaining.is_zero() {
                    break;
                }
                cx.background_executor()
                    .timer(remaining.min(WAKE_CHECK))
                    .await;
            }
        }
    });
    Read {
        access: Access::Checking,
        origin: None,
        renewal: SessionRenewal::default(),
        _task: task,
    }
}

#[cfg(feature = "test-support")]
mod test_support;
#[cfg(test)]
mod tests;
