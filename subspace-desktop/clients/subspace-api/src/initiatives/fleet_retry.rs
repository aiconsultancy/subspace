//! Reading the memberships again, with backoff, while an assigned fleet
//! could not be read.

use std::collections::HashMap;
use std::time::Duration;

use crate::model::MemberInitiative;

use gpui_kit::Task;

/// The first wait before reading memberships again after a fleet lookup
/// failed; each further failure doubles it, up to the maximum.
const FLEET_RETRY_FIRST: Duration = Duration::from_secs(5);
pub(super) const FLEET_RETRY_MAX: Duration = Duration::from_secs(300);
const FLEET_RETRY_MAX_DOUBLINGS: u32 = 6;

/// Reads of the memberships again while an assigned fleet could not be
/// read, with backoff.
#[derive(Default)]
pub(super) struct FleetRetry {
    pub(super) task: Option<Task<()>>,
    pub(super) failures: u32,
}

impl FleetRetry {
    /// The wait before the next retry, counting this failure, or `None`
    /// once no assigned fleet is `unresolved`.
    pub(super) fn next(&mut self, unresolved: bool) -> Option<Duration> {
        if !unresolved {
            self.failures = 0;
            return None;
        }
        let doublings = self.failures.min(FLEET_RETRY_MAX_DOUBLINGS);
        self.failures = self.failures.saturating_add(1);
        Some(
            FLEET_RETRY_FIRST
                .saturating_mul(1 << doublings)
                .min(FLEET_RETRY_MAX),
        )
    }
}

/// A successful membership read confirms that the assignment still exists.
/// Keep its last fleet record for a transient lookup failure in this scope.
/// The retry markers remain until the API returns fresh fleet details.
pub(super) fn retain_transient(items: &mut [MemberInitiative], previous: &[MemberInitiative]) {
    let known: HashMap<_, _> = previous
        .iter()
        .flat_map(MemberInitiative::assigned_fleets)
        .map(|fleet| (&fleet.id, fleet))
        .collect();
    for item in items {
        for id in &item.retry_fleet_ids {
            let Some(fleet) = known.get(id) else { continue };
            if item.fleet_id.as_ref() == Some(id) {
                item.fleet = Some((*fleet).clone());
            } else {
                item.additional_fleets.push((*fleet).clone());
            }
        }
    }
}
