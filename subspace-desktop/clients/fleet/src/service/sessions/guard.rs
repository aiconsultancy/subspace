//! Retire managed credentials even while a renewal request is pending.

use std::time::SystemTime;

use gpui_kit::{Context, Entity, Task};
use subspace_api_client::{initiatives::Catalog, signed_in_generation};

use super::{Access, FleetApi};
use crate::directory::{FleetRecord, address_of};

impl FleetApi {
    pub(in crate::service) fn permits_saved_access(&self, record: &FleetRecord) -> bool {
        !self.reads.sessions.contains_key(&record.id)
    }

    pub(super) fn remember_recorded_assigned_addresses(&mut self, fleets: &[FleetRecord]) {
        let sessions = &self.reads.sessions;
        self.reads.assigned_endpoints.extend(
            fleets
                .iter()
                .filter(|record| sessions.contains_key(&record.id))
                .filter_map(|record| address_of(record).ok())
                .map(|address| address.as_str().to_owned()),
        );
    }

    pub(super) fn remember_managed_endpoints(&mut self, id: &str) {
        let Some(record) = self.record(id).filter(|record| self.managed(record)) else {
            return;
        };
        let recorded = address_of(record).ok();
        let registered = self.reads.sessions[id].origin.clone();
        self.reads.assigned_endpoints.extend(
            recorded
                .into_iter()
                .chain(registered)
                .map(|address| address.as_str().to_owned()),
        );
    }

    /// Addresses unavailable to saved Fleet Console connections. Remembering
    /// the addresses lets the fence survive logout without keeping any leases.
    pub fn blocked_standalone_endpoints(&self) -> Vec<String> {
        let mut blocked = self.reads.assigned_endpoints.clone();
        for record in self
            .fleets
            .iter()
            .filter(|record| !self.permits_saved_access(record))
        {
            if let Ok(address) = address_of(record) {
                blocked.insert(address.as_str().to_owned());
            }
        }
        blocked.into_iter().collect()
    }

    pub(super) fn retire_expired(&mut self, now: SystemTime, cx: &mut Context<Self>) {
        let expired: Vec<_> = self
            .reads
            .sessions
            .iter()
            .filter_map(|(id, read)| match &read.access {
                Access::Managed(Some(session)) if session.expires <= now => Some(id.clone()),
                _ => None,
            })
            .collect();
        for id in expired {
            self.apply_session(&id, Access::Managed(None), None, cx);
        }
    }
}

/// A fleet-only window can outlive the account without any tracker Space open.
pub(in crate::service) fn track_account(
    catalogue: Entity<Catalog>,
    cx: &mut Context<FleetApi>,
) -> Task<()> {
    let mut account = signed_in_generation();
    cx.spawn(async move |this, cx| {
        loop {
            cx.background_executor()
                .timer(crate::service::follow::TICK)
                .await;
            let current = signed_in_generation();
            let changed = std::mem::replace(&mut account, current) != current;
            if this
                .update(cx, |this, cx| {
                    if changed {
                        this.set_fleets(Vec::new(), cx);
                        catalogue.update(cx, |catalogue, cx| catalogue.refresh(cx));
                    } else {
                        this.retire_expired(SystemTime::now(), cx);
                    }
                })
                .is_err()
            {
                break;
            }
        }
    })
}
