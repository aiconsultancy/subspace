use gpui_kit::Context;

use super::{Catalog, IdentityObservation};
use crate::Error;

impl Catalog {
    /// Retire the old membership and cancel an in-flight refresh on a proven
    /// change of actor or an explicit API access refusal.
    pub fn observe_identity(&mut self, observation: &IdentityObservation, cx: &mut Context<Self>) {
        if self.record_identity(observation) {
            if observation.1.is_ok() {
                self.refresh(cx);
            } else {
                cx.notify();
            }
        }
    }

    /// Retires everything read for another account or organisation scope:
    /// the items, the selection, fleet retries and a read in flight, whose
    /// answer is then dropped. True when something was retired.
    pub(super) fn fence_scope(&mut self, scope: Option<u64>) -> bool {
        if self.scope == scope {
            return false;
        }
        self.scope = scope;
        let actor = self.actor.clone();
        self.reset(actor);
        true
    }

    pub(super) fn record_identity(&mut self, (started_at, identity): &IdentityObservation) -> bool {
        if self.verified_at.is_some_and(|seen| seen >= *started_at) || !authoritative(identity) {
            return false;
        }
        self.verified_at = Some(*started_at);
        self.fence_identity(identity)
    }

    pub(super) fn fence_identity(&mut self, identity: &Result<String, Error>) -> bool {
        let actor = match identity {
            Ok(actor) => Some(actor.as_str()),
            Err(Error::SignInNeeded | Error::Forbidden) => None,
            Err(_) => return false,
        };
        if self.actor.as_deref() == actor && (actor.is_some() || self.fetch.is_none()) {
            return false;
        }
        self.reset(actor.map(str::to_owned));
        true
    }
}

fn authoritative(identity: &Result<String, Error>) -> bool {
    matches!(
        identity,
        Ok(_) | Err(Error::SignInNeeded | Error::Forbidden)
    )
}
