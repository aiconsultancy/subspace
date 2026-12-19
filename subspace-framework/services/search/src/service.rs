pub(crate) use crate::stores::{lock_store, require_board, require_eligible};
use crate::stores::{validate_name, validate_policy};
use crate::{
    Document, Lease, Policy, Reranker, RerankerStatus, Scope, SourceStatus,
    database::{self, Store},
    files, limits, maintenance, selection, storage_error, writes,
};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, RwLock},
};

#[derive(Clone)]
pub struct Service {
    pub(crate) inner: Arc<Inner>,
}

/// A board's rule for documents no search may show at the moment.
pub(crate) type Hidden = Arc<dyn Fn(&Scope, &Document) -> bool + Send + Sync>;

pub(crate) struct Inner {
    app: String,
    pub stores: BTreeMap<String, Mutex<Store>>,
    pub reranker: RwLock<Option<Arc<dyn Reranker>>>,
    revisions: BTreeMap<String, Arc<crate::revision::Revision>>,
    pub(crate) rules: RwLock<crate::hidden::Rules>,
}

impl Service {
    pub fn search(&self, query: &crate::Query) -> Result<crate::SearchResponse, String> {
        let reranker = self.inner.reranker.read().map_err(storage_error)?.clone();
        crate::query::search(self, query, reranker)
    }

    pub fn open(root: PathBuf, app: String, boards: Vec<String>) -> Result<Self, String> {
        validate_name(&app)?;
        if boards.len() > limits::MAX_BOARDS {
            return Err("Too many search boards".into());
        }
        let root = files::directory(&root, &app)?
            .canonicalize()
            .map_err(storage_error)?;
        let mut stores = BTreeMap::new();
        let mut revisions = BTreeMap::new();
        for board in boards {
            validate_name(&board)?;
            let path = files::database_path(&root, &board)?;
            let opened = database::open(path)?;
            revisions.insert(board.clone(), opened.revision.clone());
            stores.insert(board, Mutex::new(opened));
        }
        Ok(Self {
            inner: Arc::new(Inner {
                app,
                stores,
                reranker: RwLock::new(None),
                revisions,
                rules: RwLock::default(),
            }),
        })
    }

    /// A cheap change marker for consumers displaying the results of an
    /// already submitted query. Each board's counter advances on writes.
    pub fn change_stamp(&self) -> u64 {
        self.inner
            .revisions
            .values()
            .fold(0, |stamp, revision| stamp.wrapping_add(revision.observed()))
    }

    pub fn app_id(&self) -> &str {
        &self.inner.app
    }

    pub(crate) fn lock_store(&self, board: &str) -> Result<MutexGuard<'_, Store>, String> {
        lock_store(&self.inner.stores, board)
    }

    #[cfg(test)]
    pub(crate) fn is_store_locked(&self, board: &str) -> bool {
        self.inner
            .stores
            .get(board)
            .is_some_and(|lock| lock.try_lock().is_err())
    }

    pub(crate) fn revision(&self, board: &str) -> Option<&Arc<crate::revision::Revision>> {
        self.inner.revisions.get(board)
    }

    pub fn policy(&self, board: &str) -> Result<Policy, String> {
        let store = self.lock_store(board)?;
        database::policy(&store.connection)
    }

    /// The person's choice of `board`'s policy, which a board's default never
    /// replaces afterwards.
    pub fn set_policy(&self, board: &str, policy: Policy) -> Result<(), String> {
        self.revoke(board)?;
        validate_policy(&policy)?;
        let mut store = self.lock_store(board)?;
        maintenance::set_policy(&mut store, &policy, true)
    }

    /// Applies the policy a board declares as its default, until the person
    /// chooses one with [`Service::set_policy`]. True when it changed the
    /// policy.
    pub fn offer_default(&self, board: &str, policy: Policy) -> Result<bool, String> {
        validate_policy(&policy)?;
        let mut store = self.lock_store(board)?;
        let changed = maintenance::offer_default(&mut store, &policy)?;
        if changed {
            self.revoke(board)?;
        }
        Ok(changed)
    }

    pub fn activate(&self, scope: &Scope) -> Result<(), String> {
        let activation = self.prepare_activation(scope)?;
        self.activate_prepared(&activation)
    }

    /// Background only: durable ticket capture before a routine identity lookup.
    pub fn begin_activation(&self, board: &str) -> Result<crate::ActivationTicket, String> {
        let mut store = self.lock_store(board)?;
        selection::begin(&mut store, false)
    }

    /// Background only: explicitly detach the old account before a switch lookup.
    // qual:api
    pub fn begin_transition(&self, board: &str) -> Result<crate::ActivationTicket, String> {
        self.revoke(board)?;
        let mut store = self.lock_store(board)?;
        selection::begin(&mut store, true)
    }

    pub fn prepare_activation(&self, scope: &Scope) -> Result<crate::Activation, String> {
        self.validate_scope(scope)?;
        let ticket = self.begin_activation(&scope.board)?;
        self.prepare_activation_ticket(&ticket, scope)
    }

    pub fn prepare_activation_ticket(
        &self,
        ticket: &crate::ActivationTicket,
        scope: &Scope,
    ) -> Result<crate::Activation, String> {
        self.validate_scope(scope)?;
        let store = self.lock_store(&scope.board)?;
        selection::prepare(&store, ticket, scope)
    }

    pub fn activate_prepared(&self, activation: &crate::Activation) -> Result<(), String> {
        self.validate_scope(&activation.scope)?;
        let mut store = self.lock_store(&activation.scope.board)?;
        selection::activate(&mut store, activation)
    }

    pub fn lease(&self, scope: &Scope) -> Result<Lease, String> {
        self.validate_scope(scope)?;
        let mut store = self.lock_store(&scope.board)?;
        writes::lease(&mut store, scope)
    }

    pub fn upsert(&self, scope: &Scope, documents: &[Document]) -> Result<(), String> {
        let lease = self.lease(scope)?;
        self.upsert_leased(&lease, documents)
    }

    /// Captures a fresh write sequence only while the original run's generation
    /// remains active. Clear/re-enable and away/back transitions cannot revive it.
    pub fn renew_lease(&self, lease: &Lease) -> Result<Lease, String> {
        self.validate_scope(&lease.scope)?;
        let mut store = self.lock_store(&lease.scope.board)?;
        writes::lease_generation(&mut store, &lease.scope, Some(lease.generation))
    }

    pub fn upsert_leased(&self, lease: &Lease, documents: &[Document]) -> Result<(), String> {
        self.validate_scope(&lease.scope)?;
        let mut store = self.lock_store(&lease.scope.board)?;
        writes::upsert(&mut store, lease, documents)
    }

    /// Replaces relation identities and the optional project facet for one
    /// retained document. Board adapters call this after a successful publish.
    // qual:api
    pub fn index_metadata(
        &self,
        scope: &Scope,
        id: &str,
        metadata: &crate::IndexMetadata,
    ) -> Result<(), String> {
        self.index_metadata_batch(scope, &[(id.to_owned(), metadata.clone())])
    }

    /// [`Service::index_metadata`] for up to 100 retained documents in one
    /// transaction.
    pub fn index_metadata_batch(
        &self,
        scope: &Scope,
        entries: &[(String, crate::IndexMetadata)],
    ) -> Result<(), String> {
        self.validate_scope(scope)?;
        let mut store = self.lock_store(&scope.board)?;
        crate::metadata::write(&mut store, scope, entries)
    }

    /// A board's own retained documents matching the query's filters, newest
    /// first, with their payloads. Fails when the scope is not active or
    /// caching is off.
    pub fn records(
        &self,
        scope: &Scope,
        query: &crate::RecordQuery,
    ) -> Result<crate::RecordPage, String> {
        self.validate_scope(scope)?;
        let store = self.lock_store(&scope.board)?;
        crate::records::page(&store, scope, query)
    }

    /// The parents of a board's retained documents matching `filters`, with
    /// their counts, newest first.
    pub fn groups(
        &self,
        scope: &Scope,
        filters: &crate::Filters,
        limit: usize,
    ) -> Result<Vec<crate::RecordGroup>, String> {
        self.validate_scope(scope)?;
        let store = self.lock_store(&scope.board)?;
        crate::records::groups(&store, scope, filters, limit)
    }

    /// Deletes every retained document of the scope matching `filters`, which
    /// must name at least one facet. Returns how many went.
    // qual:api
    pub fn remove_matching(
        &self,
        scope: &Scope,
        filters: &crate::Filters,
    ) -> Result<usize, String> {
        let lease = self.lease(scope)?;
        let mut store = self.lock_store(&scope.board)?;
        crate::records::remove(&mut store, &lease, filters)
    }

    pub fn search_filtered(
        &self,
        query: &crate::Query,
        filters: &crate::Filters,
    ) -> Result<crate::SearchResponse, String> {
        let reranker = self.inner.reranker.read().map_err(storage_error)?.clone();
        crate::query::search_filtered(self, query, filters, reranker)
    }

    pub fn related_items(
        &self,
        reference: &crate::ReferenceIdentity,
        query: &crate::RelatedQuery,
    ) -> Result<Vec<crate::RelatedItem>, String> {
        crate::metadata::related(&self.inner.stores, &self.inner.rules, reference, query)
    }

    pub fn remove(&self, scope: &Scope, ids: &[String]) -> Result<(), String> {
        let lease = self.lease(scope)?;
        self.remove_leased(&lease, ids)
    }

    pub fn remove_leased(&self, lease: &Lease, ids: &[String]) -> Result<(), String> {
        self.validate_scope(&lease.scope)?;
        let mut store = self.lock_store(&lease.scope.board)?;
        writes::remove(&mut store, lease, ids)
    }

    pub fn clear(&self, board: &str) -> Result<(), String> {
        self.revoke(board)?;
        let mut store = self.lock_store(board)?;
        maintenance::clear(&mut store)
    }

    pub fn sweep(&self) -> Result<(), String> {
        for store_lock in self.inner.stores.values() {
            let mut store = store_lock.lock().map_err(storage_error)?;
            maintenance::sweep(&mut store)?;
        }
        Ok(())
    }

    pub fn invalidate(&self, scope: &Scope) -> Result<(), String> {
        self.revoke(&scope.board)?;
        self.validate_scope(scope)?;
        let mut store = self.lock_store(&scope.board)?;
        writes::invalidate(&mut store, scope)
    }

    pub(crate) fn board_ids(&self) -> impl Iterator<Item = &String> {
        self.inner.revisions.keys()
    }

    pub(crate) fn revoke(&self, board: &str) -> Result<(), String> {
        self.inner
            .revisions
            .get(board)
            .ok_or("Board does not participate in search")?
            .revoke();
        Ok(())
    }

    pub fn sources(&self) -> Result<Vec<SourceStatus>, String> {
        const MAX_SOURCES_RETRIES: usize = 4;
        for _ in 0..MAX_SOURCES_RETRIES {
            let initial_rules = self.rules()?;
            let statuses = self.collect_sources(&initial_rules)?;
            let final_rules = self.rules()?;
            if final_rules.version == initial_rules.version {
                return Ok(statuses);
            }
        }
        // Fallback under continuous rule churn: acquire all stores in BTreeMap
        // order before taking the rules read guard so active boards and store
        // status reads form one consistent snapshot.
        let mut locked = Vec::with_capacity(self.inner.stores.len());
        for (board, store_lock) in &self.inner.stores {
            locked.push((board, store_lock.lock().map_err(storage_error)?));
        }
        let rules = self.inner.rules.read().map_err(storage_error)?;
        let mut remaining = std::time::Duration::from_secs(2);
        let mut statuses = Vec::new();
        for (board, mut store) in locked {
            if !rules.includes(board) {
                continue;
            }
            let started = std::time::Instant::now();
            statuses.push(crate::sources::source(
                board,
                &mut store,
                started + remaining,
            )?);
            remaining = remaining.saturating_sub(started.elapsed());
        }
        Ok(statuses)
    }

    fn collect_sources(&self, rules: &crate::hidden::Rules) -> Result<Vec<SourceStatus>, String> {
        let mut remaining = std::time::Duration::from_secs(2);
        let mut statuses = Vec::new();
        for (board, store_lock) in &self.inner.stores {
            if !rules.includes(board) {
                continue;
            }
            let mut store = store_lock.lock().map_err(storage_error)?;
            if !self.rules()?.includes(board) {
                continue;
            }
            let started = std::time::Instant::now();
            statuses.push(crate::sources::source(
                board,
                &mut store,
                started + remaining,
            )?);
            remaining = remaining.saturating_sub(started.elapsed());
        }
        Ok(statuses)
    }

    pub fn set_reranker(&self, reranker: Arc<dyn Reranker>) {
        if let Ok(mut slot) = self.inner.reranker.write() {
            *slot = Some(reranker);
        }
    }

    pub fn reranker_status(&self) -> Option<RerankerStatus> {
        let reranker = self.inner.reranker.read().ok()?.clone();
        reranker.map(|reranker| reranker.status())
    }

    pub fn install_reranker(&self) -> Result<(), String> {
        let reranker = self.inner.reranker.read().map_err(storage_error)?.clone();
        reranker
            .ok_or("Local reranker is unavailable")?
            .install()
            .map_err(|_| "Local reranker installation failed".into())
    }

    pub(crate) fn validate_scope(&self, scope: &Scope) -> Result<(), String> {
        if scope.app != self.app_id()
            || scope.account.is_empty()
            || scope.endpoint.is_empty()
            || [&scope.account, &scope.endpoint, &scope.tenant]
                .iter()
                .any(|value| value.len() > limits::MAX_IDENTIFIER)
        {
            return Err("Invalid search scope".into());
        }
        Ok(())
    }
}
