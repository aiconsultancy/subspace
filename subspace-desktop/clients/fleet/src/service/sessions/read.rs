//! Transitions in a fleet's managed session and its native read lease.

use super::{Access, FleetAddress, Read, SessionRenewal};

impl Read {
    /// Keep a usable bearer through a transient failure at the same origin.
    /// Return whether a replacement changed the scope, or none if unchanged.
    pub(super) fn replace(
        &mut self,
        mut access: Access,
        origin: Option<FleetAddress>,
    ) -> Option<bool> {
        let changed_origin = origin.is_some() && origin != self.origin;
        if !changed_origin && self.has_usable_lease_during(&access) {
            return None;
        }
        if changed_origin {
            self.origin = origin;
        }
        if self.managed() && !matches!(access, Access::Managed(_)) {
            access = Access::Managed(None);
        }
        if !changed_origin && self.access == access {
            return None;
        }
        let scope_changed = changed_origin || !self.access.same_scope(&access);
        self.access = access;
        Some(scope_changed)
    }

    fn has_usable_lease_during(&self, access: &Access) -> bool {
        *access == Access::Transient
            && matches!(&self.access, Access::Managed(Some(session)) if session.client().is_ok())
    }

    pub(super) fn publish_lease(&mut self, scope_changed: bool, revision: u64) {
        if scope_changed {
            self.renewal.clear();
            self.renewal = SessionRenewal::default();
        }
        if let Ok(client) = self.access.client() {
            self.renewal.publish(revision, client);
        }
    }
}
