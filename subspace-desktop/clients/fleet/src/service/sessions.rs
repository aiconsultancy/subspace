//! Short-lived Stargate read sessions, issued to the signed-in Subspace account.

use std::time::{Duration, Instant};

use gpui_kit::{AppContext as _, Context, Entity, Task};
use subspace_api_client::{
    Backend, Client, Error, StargateSession, initiatives::Catalog, signed_in_generation,
};
use subspace_framework::core::Secret;
use url::Url;

use super::{FleetApi, FleetInfo};
use crate::directory::{self, FleetRecord, FleetState, TokenLoad, address_of, headscale_managed};
use crate::{FleetAddress, FleetClient};

const MAX_LIFETIME: Duration = Duration::from_secs(300);
const REFRESH_EARLY: Duration = Duration::from_secs(60);
const RECHECK: Duration = Duration::from_secs(30);

#[derive(PartialEq, Eq)]
pub(super) enum Access {
    Checking,
    Direct,
    Unknown,
    Managed(Option<Session>),
}

#[derive(PartialEq, Eq)]
pub(super) struct Session {
    address: FleetAddress,
    token: Secret,
    account: Option<u64>,
    expires: Instant,
}

pub(super) struct Read {
    pub(super) access: Access,
    _task: Task<()>,
}

impl Access {
    pub(super) fn client(&self) -> Result<FleetClient, FleetState> {
        match self {
            Self::Checking => Err(FleetState::Checking),
            Self::Managed(Some(session)) => session.client(),
            _ => Err(FleetState::ManagedUnavailable),
        }
    }

    fn recheck_after(&self) -> Duration {
        match self {
            Self::Managed(Some(session)) => session
                .expires
                .saturating_duration_since(Instant::now())
                .saturating_sub(REFRESH_EARLY)
                .max(Duration::from_secs(1)),
            Self::Direct => MAX_LIFETIME,
            _ => RECHECK,
        }
    }

    fn same_scope(&self, next: &Self) -> bool {
        matches!((self, next), (Self::Managed(Some(old)), Self::Managed(Some(new)))
            if old.address == new.address && old.account == new.account)
    }
}

impl Session {
    fn issued(registered: &str, issued: StargateSession, started: Instant) -> Option<Self> {
        let (origin, token, lifetime) = issued.into_parts();
        if origin != registered || !canonical_origin(&origin) {
            return None;
        }
        let expires = started + lifetime.min(MAX_LIFETIME);
        if expires <= Instant::now() || crate::tokens::clean_token(&token).ok()? != token.expose() {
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

fn read_access(fleet: &str) -> Access {
    let account = signed_in_generation();
    let Ok(client) = Client::new() else {
        return Access::Unknown;
    };
    let access = match client.stargate_read_origin(fleet) {
        Ok(Some(origin)) => {
            let started = Instant::now();
            Access::Managed(
                client
                    .stargate_read_session(fleet)
                    .ok()
                    .and_then(|issued| Session::issued(&origin, issued, started)),
            )
        }
        Ok(None) | Err(Error::NotFound) => Access::Direct,
        Err(_) => Access::Unknown,
    };
    if account == signed_in_generation() && !client.account_changed() {
        access
    } else {
        Access::Unknown
    }
}

fn requires_managed_route(record: &FleetRecord) -> bool {
    crate::configured_operator_proxy().is_some()
        && !address_of(record).is_ok_and(|address| headscale_managed(&address))
}

impl FleetApi {
    /// A ready client for one-shot reads with the fleet's current session
    /// or saved token. Run its calls in the background.
    pub fn client(&self, fleet: &str) -> Result<FleetClient, FleetState> {
        let record = self.record(fleet).ok_or(FleetState::NotConfigured)?;
        if let Some(session) = self
            .reads
            .sessions
            .get(fleet)
            .filter(|_| self.managed(record))
        {
            return session.access.client();
        }
        directory::ready_client(record, self.token_load(fleet))
    }

    pub(super) fn managed(&self, record: &FleetRecord) -> bool {
        self.reads.sessions.get(&record.id).is_some_and(|session| {
            session.access != Access::Direct || requires_managed_route(record)
        })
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
            managed: self.managed(record),
            record: record.clone(),
        }
    }

    pub(super) fn sync_sessions(&mut self, fleets: &[FleetRecord], cx: &mut Context<Self>) {
        self.reads
            .sessions
            .retain(|id, _| fleets.iter().any(|fleet| &fleet.id == id));
        if self.catalogue.is_none() || subspace_api_client::backend() != Backend::Subspace {
            return;
        }
        for fleet in fleets {
            self.reads
                .sessions
                .entry(fleet.id.clone())
                .or_insert_with(|| watch(fleet.id.clone(), cx));
        }
    }

    fn apply_session(&mut self, id: &str, mut access: Access, cx: &mut Context<Self>) {
        let Some(read) = self.reads.sessions.get_mut(id) else {
            return;
        };
        if matches!(read.access, Access::Managed(_)) && !matches!(access, Access::Managed(_)) {
            access = Access::Managed(None);
        }
        if read.access == access {
            return;
        }
        let scope_changed = !read.access.same_scope(&access);
        read.access = access;
        let load_token = matches!(read.access, Access::Direct)
            && self
                .record(id)
                .is_some_and(|record| !requires_managed_route(record))
            && self.tokens.get(id) == Some(&TokenLoad::Loading);
        if load_token {
            self.load_token(id.to_owned(), cx);
        }
        if scope_changed {
            self.connection_revisions
                .insert(id.to_owned(), self.directory_revision.wrapping_add(1));
        }
        self.changed(cx);
    }
}

/// A fleet-only window can outlive the account without any tracker Space open.
pub(super) fn track_account(catalogue: Entity<Catalog>, cx: &mut Context<FleetApi>) -> Task<()> {
    let mut account = signed_in_generation();
    cx.spawn(async move |this, cx| {
        loop {
            cx.background_executor().timer(super::follow::TICK).await;
            let current = signed_in_generation();
            if std::mem::replace(&mut account, current) != current
                && this
                    .update(cx, |this, cx| {
                        this.set_fleets(Vec::new(), cx);
                        catalogue.update(cx, |catalogue, cx| catalogue.refresh(cx));
                    })
                    .is_err()
            {
                break;
            }
        }
    })
}

fn watch(fleet: String, cx: &mut Context<FleetApi>) -> Read {
    let task = cx.spawn(async move |this, cx| {
        loop {
            let id = fleet.clone();
            let access = cx.background_spawn(async move { read_access(&id) }).await;
            let next = access.recheck_after();
            if this
                .update(cx, |this, cx| this.apply_session(&fleet, access, cx))
                .is_err()
            {
                break;
            }
            cx.background_executor().timer(next).await;
        }
    });
    Read {
        access: Access::Checking,
        _task: task,
    }
}

#[cfg(test)]
mod tests;
