//! The three tracker Spaces share the signed-in API account. Each keeps its
//! own retained documents in the Framework store, with the index and the
//! typed record payload written together.

mod documents;
#[cfg(feature = "gpui")]
mod watching;

use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicU64, Ordering},
};
#[cfg(feature = "gpui")]
use std::time::Duration;

#[cfg(feature = "gpui")]
use gpui_kit::{App, AppContext as _, Global, Task};

use serde::{Serialize, de::DeserializeOwned};
use subspace_framework::agent_tools::{ToolEnvironment, ToolHost};
use subspace_framework::search::{
    Document, Filters, Hit, Lease, ReadPermit, RecordQuery, Scope, Service, Target,
};

use crate::{Client, Error, NativeLease, signed_in_generation};

pub(crate) use documents::{decision, issue, milestone, planning_project};

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Source {
    Issues,
    Decisions,
    Projects,
}

impl Source {
    pub fn id(self) -> &'static str {
        match self {
            Self::Issues => "issues",
            Self::Decisions => "decisions",
            Self::Projects => "projects",
        }
    }
}

#[cfg(feature = "gpui")]
const BIND_RETRY: Duration = Duration::from_secs(5);
const RECORD_PAGE_SIZE: usize = 100;
const CACHE_PAYLOAD_BYTES: usize = 32_000;
// A batch must fit the store's 1 MiB encoded write limit.
const WRITE_BATCH_SIZE: usize = 8;

static DESKTOP: OnceLock<Service> = OnceLock::new();
static VERIFIED: Mutex<Option<Identity>> = Mutex::new(None);
static ACCESS_REVISION: AtomicU64 = AtomicU64::new(0);

/// Changes when the API tells the desktop to discard the current project access.
pub fn access_revision() -> u64 {
    ACCESS_REVISION.load(Ordering::Acquire)
}

pub(crate) fn project_access_changed() {
    ACCESS_REVISION.fetch_add(1, Ordering::AcqRel);
    if let Ok(mut verified) = VERIFIED.lock() {
        *verified = None;
    }
    if let Some(service) = DESKTOP.get() {
        for board in [Source::Issues, Source::Decisions, Source::Projects] {
            service.visibility_changed(board.id());
        }
    }
}

struct Identity {
    generation: u64,
    revision: u64,
    scope: Option<Scope>,
}

impl Identity {
    fn scope(&self, source: Source) -> Option<Scope> {
        self.scope.as_ref().map(|scope| Scope {
            board: source.id().into(),
            ..scope.clone()
        })
    }
}

/// Register before the shared search tools can serve results, including in
/// headless mode where the desktop account is unavailable.
pub fn register(environment: &ToolEnvironment, source: Source) {
    let Some(service) = &environment.search else {
        return;
    };
    let desktop = environment.host == ToolHost::App;
    let _ = service.set_hidden_scoped(source.id(), move |scope, _| {
        !desktop || !current_scope(scope)
    });
    if desktop {
        let _ = DESKTOP.set(service.clone());
    }
}

#[cfg(feature = "gpui")]
#[derive(Default)]
struct BindingTasks(Vec<(Source, Task<()>)>);
#[cfg(feature = "gpui")]
impl Global for BindingTasks {}

#[cfg(feature = "gpui")]
/// Reopen retained scopes after sign-in, even before the Space is visited.
pub fn start(source: Source, cx: &mut App) {
    let task = cx.spawn(async move |cx| {
        let mut bound = None;
        loop {
            let current = signed_in_generation();
            let ready = cx.update(|cx| crate::native::ready(cx, current));
            if ready && bound != current {
                let activated = cx
                    .background_spawn(async move {
                        Client::new().ok().and_then(|client| {
                            Cache::for_client(&client, source).map(|cache| cache.generation)
                        })
                    })
                    .await;
                bound = activated;
            }
            cx.background_executor().timer(BIND_RETRY).await;
        }
    });
    cx.default_global::<BindingTasks>().0.push((source, task));
    watching::start(cx);
}

#[cfg(feature = "gpui")]
pub fn stop(source: Source, cx: &mut App) {
    let tasks = &mut cx.default_global::<BindingTasks>().0;
    tasks.retain(|(active, _)| *active != source);
    if tasks.is_empty() {
        watching::stop(cx);
        project_access_changed();
    }
}

fn current_scope(scope: &Scope) -> bool {
    let generation = signed_in_generation();
    VERIFIED.lock().is_ok_and(|verified| {
        verified
            .as_ref()
            .filter(|identity| {
                Some(identity.generation) == generation && identity.revision == access_revision()
            })
            .and_then(|identity| identity.scope.as_ref())
            .is_some_and(|current| {
                current.app == scope.app
                    && current.endpoint == scope.endpoint
                    && current.tenant == scope.tenant
                    && current.account == scope.account
            })
    })
}

struct Envelope<'a> {
    rich: bool,
    payload: &'a str,
}

fn envelope(document: &Document) -> Option<Envelope<'_>> {
    let (kind, payload) = document.payload.as_deref()?.split_once('\n')?;
    Some(Envelope {
        rich: kind == "detail",
        payload,
    })
}

/// The shell checks the read permit. Check the account again before routing
/// an old search hit into a new session.
pub fn may_open(hit: &Hit, source: Source) -> bool {
    hit.target.scope.board == source.id() && current_scope(&hit.target.scope)
}

/// A restored detail can only be presented while its record and account
/// still stand. Its caller may refresh the same record in the background.
#[derive(Clone)]
pub struct Restored<T> {
    value: T,
    permit: ReadPermit,
    generation: u64,
}

impl<T> Restored<T> {
    pub fn current(&self) -> Option<&T> {
        (self.permit.valid() && signed_in_generation() == Some(self.generation))
            .then_some(&self.value)
    }

    pub fn map<U>(self, convert: impl FnOnce(T) -> U) -> Restored<U> {
        Restored {
            value: convert(self.value),
            permit: self.permit,
            generation: self.generation,
        }
    }
}

pub(crate) struct Cache {
    service: Service,
    scope: Scope,
    generation: u64,
    lease: Lease,
}

impl Cache {
    pub(crate) fn for_client(client: &Client, source: Source) -> Option<Self> {
        let service = desktop_service()?;
        if !service.policy(source.id()).ok()?.enabled {
            return None;
        }
        let Some(NativeLease(Some(generation))) = client.native_lease else {
            return None;
        };
        if client.service() == crate::Backend::Nett && client.organisation().is_none() {
            return None;
        }
        let scope = identity(client, &service, source, generation)?;
        // Repeat the activation only when necessary. A policy change can
        // retire the old lease and move the board back to an unbound store.
        let lease = service
            .lease(&scope)
            .or_else(|_| {
                client.current().map_err(|error| error.to_string())?;
                service.activate(&scope)?;
                service.lease(&scope)
            })
            .ok()?;
        client.current().ok()?;
        Some(Self {
            service,
            scope,
            generation,
            lease,
        })
    }

    pub(crate) fn read<T: DeserializeOwned>(&self, id: &str) -> Option<Restored<T>> {
        let target = self.target(id);
        let cached = self.service.read_fenced(&target).ok()??;
        let payload = envelope(&cached.document)?.payload;
        Some(Restored {
            value: serde_json::from_str(payload).ok()?,
            permit: cached.permit,
            generation: self.generation,
        })
    }

    pub(crate) fn documents(&self, kind: &str, parent: Option<&str>) -> Option<Vec<Document>> {
        let mut query = RecordQuery {
            filters: Filters {
                kind: Some(kind.into()),
                parent_id: parent.map(str::to_owned),
                ..Filters::default()
            },
            limit: RECORD_PAGE_SIZE,
            ..RecordQuery::default()
        };
        let mut documents = Vec::new();
        loop {
            let page = self.service.records(&self.scope, &query).ok()?;
            documents.extend(page.documents);
            if page.next.is_none() {
                return Some(documents);
            }
            query.before = page.next;
        }
    }

    pub(crate) fn remove(&self, ids: &[String]) {
        for batch in ids.chunks(RECORD_PAGE_SIZE) {
            if signed_in_generation() != Some(self.generation) {
                break;
            }
            let _ = self.service.remove_leased(&self.lease, batch);
        }
    }

    fn target(&self, id: &str) -> Target {
        Target {
            scope: self.scope.clone(),
            id: id.into(),
        }
    }

    pub(crate) fn publish<T: Serialize>(
        &self,
        records: impl IntoIterator<Item = (documents::Entry, Option<T>)>,
    ) {
        if signed_in_generation() != Some(self.generation) {
            return;
        }
        let mut batch = Vec::new();
        for (entry, value) in records {
            let wanted = self.target(&entry.id);
            if value.is_none()
                && let Ok(Some(current)) = self.service.read(&wanted)
                && current.metadata == entry.stamp
                && envelope(&current).is_some_and(|record| record.rich)
            {
                continue;
            }
            let kind = if value.is_some() { "detail" } else { "summary" };
            let Ok(payload) = serde_json::to_string(&value) else {
                continue;
            };
            // The Framework caps a single payload. Oversized records still
            // contribute their bounded searchable text.
            let payload = if payload.len() > CACHE_PAYLOAD_BYTES {
                "null"
            } else {
                &payload
            };
            batch.push(entry.document(format!("{kind}\n{payload}")));
        }
        for chunk in batch.chunks(WRITE_BATCH_SIZE) {
            let _ = self.service.upsert_leased(&self.lease, chunk);
        }
    }

    pub(crate) fn remove_missing(&self, id: &str, error: &Error) {
        if matches!(error, Error::NotFound | Error::Forbidden)
            && signed_in_generation() == Some(self.generation)
        {
            self.remove(&[id.to_owned()]);
        }
    }
}

fn desktop_service() -> Option<Service> {
    #[cfg(test)]
    if let Some(service) = tests::SERVICE.with(|slot| slot.borrow().clone()) {
        return Some(service);
    }
    DESKTOP.get().cloned()
}

#[cfg(test)]
mod tests;

fn identity(client: &Client, service: &Service, source: Source, generation: u64) -> Option<Scope> {
    client.current().ok()?;
    let revision = access_revision();
    if let Some(identity) = VERIFIED
        .lock()
        .ok()?
        .as_ref()
        .filter(|id| id.generation == generation && id.revision == revision)
    {
        return identity.scope(source);
    }
    // No lock is held over the network. The lease is checked after /me,
    // before the result can authorise this account's retained records.
    let me = client.me().ok()?;
    // The scoped account is verified, but offline records cannot prove its
    // current access. Remember the disabled cache until the next access change.
    let scope = me.scoped_access().is_none().then(|| Scope {
        app: service.app_id().into(),
        board: source.id().into(),
        endpoint: client.api_origin().to_owned(),
        tenant: client.organisation().unwrap_or_default().to_owned(),
        account: me.user_id,
    });
    let mut verified = VERIFIED.lock().ok()?;
    if revision != access_revision() {
        return None;
    }
    // Compute the generation outside the search service locks.
    client.current().ok()?;
    let identity = Identity {
        generation,
        revision,
        scope,
    };
    let binding = identity.scope(source);
    if verified
        .as_ref()
        .is_none_or(|previous| previous.generation != generation || previous.revision != revision)
    {
        *verified = Some(identity);
        for board in [Source::Issues, Source::Decisions, Source::Projects] {
            service.visibility_changed(board.id());
        }
    }
    binding
}
