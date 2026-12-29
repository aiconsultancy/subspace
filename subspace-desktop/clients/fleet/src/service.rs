//! The app-wide fleet service, one per process ([`FleetApi::shared`]): the
//! fleets the person's initiatives belong to, with the address the
//! Subspace API records for each, the token saved for it on this computer,
//! a ready client for one-shot reads and at most one event stream per
//! fleet, however many Spaces follow it.
//!
//! ```ignore
//! let fleets = FleetApi::shared(cx);
//! // Keep the handle while the view shows the fleet; dropping it lets the
//! // stream close when nothing else follows the fleet.
//! self.follow = Some(fleets.update(cx, |fleets, cx| fleets.follow("aurora", cx)));
//! cx.observe(&fleets, |this, fleets, cx| {
//!     let fleets = fleets.read(cx);
//!     this.state = fleets.state("aurora");
//!     this.snapshot = fleets.snapshot("aurora");
//!     cx.notify();
//! })
//! .detach();
//! ```

mod follow;
mod queue;
mod retry;
mod sessions;
mod tokens;
mod watch;

pub use follow::FleetFollow;
pub use tokens::TokenError;
pub use watch::ActivityWatch;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use gpui_kit::{App, AppContext as _, Context, Entity, Global, Subscription, Task};
use subspace_api_client::initiatives::Catalog;

use crate::directory::{self, FleetRecord, FleetState, TokenLoad};
use crate::feed::FleetSnapshot;
use crate::tokens::TokenStore;
use crate::{FleetAddress, FleetClient};
use follow::{Followed, Interest};

struct Session(Entity<FleetApi>);
impl Global for Session {}

struct Catalogue {
    _changes: Subscription,
    _account: Option<Task<()>>,
}

/// The least time between two reads of one fleet's token after the secret
/// store could not read it, whoever asks: a locked macOS keychain may ask
/// the person to unlock it on every read.
const REREAD_INTERVAL: Duration = Duration::from_secs(5);

/// A fleet the person's initiatives belong to.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct FleetInfo {
    /// The fleet as the Subspace API records it: ID, name and the address
    /// as recorded, usable or not.
    pub record: FleetRecord,
    /// The recorded address, checked, when it is usable.
    pub address: Option<FleetAddress>,
    /// Access provided through the signed-in account instead of a saved token.
    pub managed: bool,
    pub state: FleetState,
}

/// A ready Fleet connection's access scope and credential generation.
/// Views can compare this without retaining a copy of the token.
#[derive(Eq)]
pub struct FleetAccess {
    address: crate::FleetAddress,
    revision: u64,
    session_expiry: Option<SystemTime>,
}

impl PartialEq for FleetAccess {
    fn eq(&self, other: &Self) -> bool {
        self.address == other.address && self.revision == other.revision
    }
}

impl FleetAccess {
    /// Also compare the specific bearer used by a read.
    pub fn same_credential(&self, other: &Self) -> bool {
        self == other && self.session_expiry == other.session_expiry
    }
}

/// A Retry waiting for its fleet's interval: the generation it was asked
/// in, its own identity and when the person asked.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Deferred {
    generation: u64,
    id: u64,
    asked: Instant,
}

/// What the service keeps of its credential reads.
#[derive(Default)]
struct Reads {
    sessions: BTreeMap<String, sessions::Read>,
    assigned_endpoints: std::collections::BTreeSet<String>,
    /// When each fleet's unreadable token was last read again, or allowed
    /// to be: the interval runs from here.
    last: BTreeMap<String, Instant>,
    /// When a read of each fleet's token last actually started. A waiting
    /// Retry that a read started after it has been answered by that read.
    started: BTreeMap<String, Instant>,
    /// Each fleet a Retry asked about too soon, with its generation then:
    /// it is read once its interval ends, unless it changed meanwhile.
    deferred: BTreeMap<String, Deferred>,
    /// The last waiting Retry's identity, so each consumes only its own.
    deferrals: u64,
    /// The fleets the person cleared whose token no delete or replacement
    /// write has removed yet, each with the generation its clear began:
    /// never used again until a write or read from that generation or a
    /// later one finds it gone ([`queue`]).
    cleared: BTreeMap<String, u64>,
    /// The fleets with a re-read queued and not landed: never two at once.
    rereading: std::collections::BTreeSet<String>,
    /// The fleets whose waiting Retry came due while a read that started
    /// before it was still in flight, with that Retry: read once that read
    /// lands and its interval ends, if it did not settle them.
    after_read: BTreeMap<String, Deferred>,
    /// Each fleet's last store operation queued ([`queue`]): the fleet's
    /// next one runs after it. One queue per fleet, so a keychain call
    /// that waits on one fleet never holds up another.
    tails: BTreeMap<String, Task<()>>,
    /// Each fleet's token generation: a save, a clear or the fleet's
    /// removal starts a new one, and a read or save that began in an older
    /// one is dropped when it lands, so a cleared or replaced token never
    /// comes back.
    generations: BTreeMap<String, u64>,
    /// The last generation handed out, across every fleet.
    generation: u64,
}

/// The service. Reach it through [`FleetApi::shared`].
pub struct FleetApi {
    store: Arc<TokenStore>,
    fleets: Vec<FleetRecord>,
    tokens: BTreeMap<String, TokenLoad>,
    /// The managed session and saved-token reads.
    reads: Reads,
    interest: Interest,
    feeds: BTreeMap<String, Followed>,
    revision: u64,
    directory_revision: u64,
    connection_revisions: BTreeMap<String, u64>,
    /// Whether the timer that checks followed fleets runs.
    ticking: bool,
    catalogue: Option<Catalogue>,
}

impl FleetApi {
    /// The process's service, created on first use, following the
    /// initiatives' fleets and the app's token store.
    pub fn shared(cx: &mut App) -> Entity<Self> {
        if let Some(session) = cx.try_global::<Session>() {
            return session.0.clone();
        }
        let catalog = Catalog::shared(cx);
        load_initiatives(&catalog, cx);
        let service = cx.new(|cx| {
            let mut service = Self::new(Arc::new(TokenStore::system()));
            let changes = cx.observe(&catalog, |this: &mut Self, catalog, cx| {
                this.set_fleets(directory::fleets_of(catalog.read(cx).memberships()), cx);
            });
            let account = (subspace_api_client::backend()
                == subspace_api_client::Backend::Subspace)
                .then(|| sessions::track_account(catalog.clone(), cx));
            service.catalogue = Some(Catalogue {
                _changes: changes,
                _account: account,
            });
            service.set_fleets(directory::fleets_of(catalog.read(cx).memberships()), cx);
            service
        });
        cx.set_global(Session(service.clone()));
        service
    }

    /// The process's service when something has created it, without
    /// creating one, so a caller that must never open the token store, such
    /// as a Space under test, can still read fleets a test set up.
    pub fn current(cx: &App) -> Option<Entity<Self>> {
        cx.try_global::<Session>().map(|session| session.0.clone())
    }

    /// Makes `service` the process's service in place of the one
    /// [`Self::shared`] would create, as a test does with one over
    /// [`TokenStore::memory`]. Only for tests: the `test-support` feature,
    /// which only dev-dependencies enable.
    #[cfg(any(test, feature = "test-support"))]
    pub fn install(service: Entity<Self>, cx: &mut App) {
        cx.set_global(Session(service));
    }

    /// A new service over `store` with `fleets`, installed as the
    /// process's ([`Self::install`]). Only for tests (`test-support`).
    // qual:api
    #[cfg(any(test, feature = "test-support"))]
    pub fn install_new(store: TokenStore, fleets: Vec<FleetRecord>, cx: &mut App) -> Entity<Self> {
        let service = cx.new(|cx| {
            let mut service = Self::new(Arc::new(store));
            service.set_fleets(fleets, cx);
            service
        });
        Self::install(service.clone(), cx);
        service
    }

    /// A service over `store` with no fleets until [`Self::set_fleets`].
    pub fn new(store: Arc<TokenStore>) -> Self {
        Self {
            store,
            fleets: Vec::new(),
            tokens: BTreeMap::new(),
            reads: Reads::default(),
            interest: Interest::default(),
            feeds: BTreeMap::new(),
            revision: 0,
            directory_revision: 0,
            connection_revisions: BTreeMap::new(),
            ticking: false,
            catalogue: None,
        }
    }

    /// Replaces the fleets, as the initiatives give them, and reads the
    /// saved token of each new one.
    pub fn set_fleets(&mut self, fleets: Vec<FleetRecord>, cx: &mut Context<Self>) {
        if fleets == self.fleets {
            return;
        }
        self.update_connection_records(&fleets);
        for gone in directory::removed(&self.fleets, &fleets) {
            self.supersede(&gone);
        }
        let new = directory::retain_tokens(&mut self.tokens, &fleets);
        self.sync_sessions(&fleets, cx);
        self.fleets = fleets;
        for fleet in new {
            if self
                .record(&fleet)
                .is_some_and(|record| self.permits_saved_access(record))
            {
                self.load_token(fleet, cx);
            }
        }
        self.changed(cx);
    }

    /// Changes whenever anything this service reports changes.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// Changes when a fleet, its recorded address or its saved token
    /// changes, but not with a followed fleet's news.
    pub fn directory_revision(&self) -> u64 {
        self.directory_revision
    }

    /// Changes when this fleet's directory record or saved token state
    /// changes, not on news from its feed or on another fleet's changes.
    pub fn connection_revision(&self, fleet: &str) -> u64 {
        self.connection_revisions
            .get(fleet)
            .copied()
            .unwrap_or_default()
    }

    fn update_connection_records(&mut self, fleets: &[FleetRecord]) {
        self.connection_revisions
            .retain(|id, _| fleets.iter().any(|fleet| &fleet.id == id));
        for fleet in fleets.iter().filter(|fleet| !self.fleets.contains(fleet)) {
            self.connection_revisions
                .insert(fleet.id.clone(), self.directory_revision.wrapping_add(1));
        }
    }

    /// Every fleet, in the initiatives' order.
    pub fn fleets(&self) -> Vec<FleetInfo> {
        self.fleets.iter().map(|record| self.info(record)).collect()
    }

    pub fn fleet(&self, fleet: &str) -> Option<FleetInfo> {
        self.record(fleet).map(|record| self.info(record))
    }

    /// The fleet's state; [`FleetState::NotConfigured`] for a fleet that
    /// is not one of the initiatives'.
    pub fn state(&self, fleet: &str) -> FleetState {
        self.fleet(fleet)
            .map_or(FleetState::NotConfigured, |info| info.state)
    }

    /// A ready client and the access scope it was created for.
    pub fn client_with_access(
        &self,
        fleet: &str,
    ) -> Result<(FleetClient, FleetAccess), FleetState> {
        let client = self.client(fleet)?;
        let access = FleetAccess {
            address: client.address().clone(),
            revision: self.connection_revision(fleet),
            session_expiry: client.session_expiry(),
        };
        Ok((client, access))
    }

    /// What the fleet's stream has delivered, while something follows it.
    pub fn snapshot(&self, fleet: &str) -> Option<FleetSnapshot> {
        self.feeds
            .get(fleet)
            .map(|followed| followed.feed.snapshot())
    }

    /// What the followed fleet has delivered for one ship, without copying the fleet.
    pub fn ship_detail(&self, fleet: &str, ship: &str) -> Option<crate::model::ShipDetail> {
        self.feeds.get(fleet)?.feed.ship_detail(ship)
    }

    /// Whether the followed Fleet API advertises the diff routes.
    pub fn supports_crew_diffs(&self, fleet: &str) -> bool {
        self.feeds
            .get(fleet)
            .is_some_and(|followed| followed.feed.supports_crew_diffs())
    }

    /// Whether the followed Fleet API advertises the Session Flow routes.
    pub fn supports_session_flow(&self, fleet: &str) -> bool {
        self.feeds
            .get(fleet)
            .is_some_and(|followed| followed.feed.supports_session_flow())
    }

    /// The matching checkout's fingerprint, if supplied by the followed fleet.
    pub fn crew_fingerprint(
        &self,
        fleet: &str,
        ship: &str,
        member: &str,
        project: Option<&str>,
    ) -> Option<String> {
        self.feeds
            .get(fleet)?
            .feed
            .crew_fingerprint(ship, member, project)
    }

    fn record(&self, fleet: &str) -> Option<&FleetRecord> {
        self.fleets.iter().find(|record| record.id == fleet)
    }

    fn token_load(&self, fleet: &str) -> &TokenLoad {
        static LOADING: TokenLoad = TokenLoad::Loading;
        self.tokens.get(fleet).unwrap_or(&LOADING)
    }

    /// Reads again every saved token the secret store could not read, as
    /// when the person has unlocked the keychain and chosen Retry. Each
    /// fleet stays **Keychain locked** until a read finds otherwise, and is
    /// read again at most once every few seconds, however often this is
    /// called: one asked sooner is read once that interval ends. Call it
    /// only when the person asks.
    pub fn reload_unreadable(&mut self, cx: &mut Context<Self>) {
        self.reload_unreadable_at(Instant::now(), cx);
    }

    pub(crate) fn reload_unreadable_at(&mut self, now: Instant, cx: &mut Context<Self>) {
        let waiting = directory::waiting(&self.tokens, &self.reads.last, now, REREAD_INTERVAL);
        self.read_due(now, cx);
        for (fleet, at) in waiting {
            self.defer_reread(fleet, now, at, cx);
        }
    }

    /// Queues a read of `fleet`'s token ([`queue`]).
    fn load_token(&mut self, fleet: String, cx: &mut Context<Self>) {
        self.enqueue(&fleet, queue::Op::Read, cx).detach();
    }

    /// The fleet's current token generation.
    fn generation_of(&self, fleet: &str) -> u64 {
        self.reads
            .generations
            .get(fleet)
            .copied()
            .unwrap_or_default()
    }

    /// Starts a new token generation for `fleet`, so every read or save
    /// still running lands in an older one and is dropped.
    fn supersede(&mut self, fleet: &str) -> u64 {
        let reads = &mut self.reads;
        // A Retry waiting from the old generation no longer holds the slot.
        reads.deferred.remove(fleet);
        reads.after_read.remove(fleet);
        reads.started.remove(fleet);
        reads.generation = reads.generation.wrapping_add(1);
        reads.generations.insert(fleet.to_owned(), reads.generation);
        reads.generation
    }

    /// Keeps where `fleet`'s token stands, announcing it only when it
    /// differs from what the service had.
    fn set_token(&mut self, fleet: &str, token: TokenLoad, cx: &mut Context<Self>) {
        if self.record(fleet).is_none() || self.tokens.get(fleet) == Some(&token) {
            return;
        }
        self.tokens.insert(fleet.to_owned(), token);
        self.connection_revisions
            .insert(fleet.to_owned(), self.directory_revision.wrapping_add(1));
        self.changed(cx);
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.revision = self.revision.wrapping_add(1);
        self.directory_revision = self.directory_revision.wrapping_add(1);
        self.reconcile(cx);
        cx.notify();
    }
}

/// Asks the catalogue for the person's initiatives, and so their fleets,
/// unless it has them. Fleet Console can be the first Space shown and ask for
/// the fleets before any other Space has loaded the initiatives.
pub(crate) fn load_initiatives(catalog: &Entity<Catalog>, cx: &mut App) {
    catalog.update(cx, |catalog, cx| {
        if !catalog.has_memberships() {
            catalog.refresh(cx);
        }
    });
}

#[cfg(test)]
mod tests;
