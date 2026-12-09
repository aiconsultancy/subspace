//! Resolve each fleet once while reading the caller's memberships.

use std::collections::HashMap;

use crate::{
    Error,
    model::{Fleet, MemberInitiative},
};

pub(super) fn resolve(
    items: &mut [MemberInitiative],
    mut read_fleet: impl FnMut(&str) -> Result<Fleet, Error>,
) {
    let mut fleets = HashMap::new();
    for fleet in items.iter().filter_map(|item| item.fleet.as_ref()) {
        fleets
            .entry(fleet.id.clone())
            .or_insert_with(|| Ok(fleet.clone()));
    }
    let mut resolve = |id: &String| {
        fleets
            .entry(id.clone())
            .or_insert_with(|| read_fleet(id))
            .clone()
    };
    for item in items {
        let mut retry = Vec::new();
        let mut read = |id: &String| {
            resolve(id)
                .inspect_err(|error| {
                    if error.is_unreachable()
                        || matches!(
                            error,
                            Error::InvalidResponse | Error::UnexpectedStatus(408 | 429 | 500..=599)
                        )
                    {
                        retry.push(id.clone());
                    }
                })
                .ok()
        };
        if item.fleet.is_none() {
            item.fleet = item.fleet_id.as_ref().and_then(&mut read);
        }
        let primary = item.fleet_id.as_ref();
        item.additional_fleets = item
            .assigned_fleet_ids()
            .iter()
            .filter(|id| {
                Some(*id) != primary && item.fleet.as_ref().is_none_or(|fleet| &fleet.id != *id)
            })
            .filter_map(&mut read)
            .collect();
        item.retry_fleet_ids = retry;
    }
}
