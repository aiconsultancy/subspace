//! Connection changes and explicit refusals invalidate the visible snapshot.

use gpui_kit::Context;
use subspace_client_fleet::{Error, FleetAccess, FleetApi, FleetState, Link};

use super::read_executor::diff_error;
use super::{DiffSource, DiffView};

impl DiffView {
    pub(super) fn set_access(
        &mut self,
        access: Option<FleetAccess>,
        cx: &mut Context<Self>,
    ) -> bool {
        if self.fleet.access == access {
            return false;
        }
        self.cancel_list();
        self.clear_snapshot(cx);
        self.fleet.access = access;
        true
    }

    pub(super) fn check_crew_access(&mut self, cx: &mut Context<Self>) -> bool {
        let DiffSource::Fleet(source) = &self.source else {
            return false;
        };
        let denial = feed_denial(&source.target.fleet, cx);
        let newly_denied = std::mem::replace(&mut self.fleet.feed_denial, denial) != denial;
        if self.fleet.access.is_none() {
            return false;
        }
        if let Some(error) = denial.filter(|_| newly_denied) {
            return self.reject_crew_access(error, cx);
        }
        let (access, error) = match source.connection(cx) {
            Ok((_, access)) => (Some(access), None),
            Err(help) => (None, Some(help)),
        };
        if !self.set_access(access, cx) {
            return false;
        }
        self.error = Some(error.unwrap_or_else(|| {
            "The Fleet connection changed. Refresh to load the diff.".to_owned()
        }));
        true
    }

    /// An authenticated read was explicitly refused. Only call this after
    /// checking that the read still belongs to the current view and access.
    pub(super) fn reject_crew_access(&mut self, error: Error, cx: &mut Context<Self>) -> bool {
        if !matches!(error, Error::TokenRefused | Error::Forbidden) {
            return false;
        }
        self.set_access(None, cx);
        self.error = Some(diff_error(error));
        true
    }
}

// A refusal invalidates the content it preceded. A later explicit refresh
// can prove access again even while the stopped feed still reports it.
fn feed_denial(fleet: &str, cx: &gpui_kit::App) -> Option<Error> {
    match FleetApi::current(cx)?.read(cx).state(fleet) {
        FleetState::Followed(Link::TokenRefused) => Some(Error::TokenRefused),
        FleetState::Followed(Link::Forbidden) => Some(Error::Forbidden),
        _ => None,
    }
}
