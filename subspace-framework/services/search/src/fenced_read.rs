//! Reading one record by its citation, plain or fenced for cached
//! navigation. A record its board's rule hides reads as absent.

use crate::{
    CachedRead, Document, ReadPermit, Service, Target,
    database::{self, Store},
    hidden::hides,
    limits, storage_error,
};

// qual:allow(coupling, oi) reason: "Reading by citation is one concern of the service, kept apart from its stores and writes in service.rs."
impl Service {
    pub fn read(&self, target: &Target) -> Result<Option<Document>, String> {
        self.validate_scope(&target.scope)?;
        if target.id.len() > limits::MAX_IDENTIFIER {
            return Err("Search target exceeds size limit".into());
        }
        let store = self.lock_store(&target.scope.board)?;
        let rules = self.rules()?;
        let snapshot = store
            .connection
            .unchecked_transaction()
            .map_err(storage_error)?;
        let document = database::read(&snapshot, &target.scope, &target.id)?
            .filter(|document| !hides(&rules, &target.scope, document));
        let Some(document) = document else {
            return Ok(None);
        };
        let current_rules = self.rules()?;
        Ok((!hides(&current_rules, &target.scope, &document)).then_some(document))
    }

    pub fn read_fenced(&self, target: &Target) -> Result<Option<CachedRead>, String> {
        self.validate_scope(&target.scope)?;
        if target.id.len() > limits::MAX_IDENTIFIER {
            return Err("Search target exceeds size limit".into());
        }
        let store = self.lock_store(&target.scope.board)?;
        let observed = store.revision.observed();
        let rules = self.rules()?;
        Ok(read(&store, target, observed)?
            .filter(|read| !hides(&rules, &target.scope, &read.document) && read.permit.valid()))
    }
}

pub(crate) fn read(
    store: &Store,
    target: &Target,
    observed: u64,
) -> Result<Option<CachedRead>, String> {
    if !crate::revision::Revision::SUPPORTED {
        return Err("Fenced cached navigation is unavailable on this platform".into());
    }
    let snapshot = store
        .connection
        .unchecked_transaction()
        .map_err(storage_error)?;
    let Some(document) = database::read(&snapshot, &target.scope, &target.id)? else {
        return Ok(None);
    };
    let policy = database::policy(&snapshot)?;
    const SECONDS_PER_DAY: i64 = 86_400;
    let expires = document
        .refreshed_at
        .saturating_add(i64::from(policy.retention_days) * SECONDS_PER_DAY);
    let permit = ReadPermit {
        revision: store.revision.clone(),
        observed,
        expires,
    };
    Ok(permit.valid().then_some(CachedRead { document, permit }))
}
