//! A Tear model of the Issues hub's list and Show more paging.
//!
//! One real `Hub`, reading an in-process loopback Subspace API fixture, feeds
//! one real `Listing`, shaped by the same snapshot view the board applies. The
//! model opens scopes, reloads, folds and unfolds groups, asks for the next
//! page, declines pages the hub was already reading a replaced list for, and
//! fails reads. It checks the paging state a person sees:
//!
//! - no group stays `More::Loading` once the hub is quiet;
//! - a `Show more` the hub declines during a reload is read once the same
//!   scope settles;
//! - a first page the hub declines is open to the next snapshot;
//! - a page reply belongs to the list installation it was asked for, so no
//!   row from a replaced list is ever shown;
//! - a lost connection keeps the rows under the Offline banner, and every
//!   other failure clears them.
//!
//! The host mirrors the board's own glue (`spaces/issues/src/seam/dispatch.rs`)
//! because that needs GPUI. Planted bug `drop-refused-deferred-more` declines a
//! page the way the board did before #265: it drops the refusal, so the group
//! is never read again. `--bug-name clear-rows-on-network-failure` plants the
//! other: a lost connection clears the rows it must keep.

// qual:allow(srp, file_length=860) reason: "One model host, its fixture and its rules read best whole; splitting the fixture from the invariants it serves hides what a trial proves."

use std::collections::BTreeSet;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use subspace_api_client::hub::{Hub, HubSnapshot, HubStatus, PageRequest, ReadError};
use subspace_api_client::{Client, ListQuery, ListTab};
use subspace_framework::client_test_support::{Mock, Request};
use subspace_issues_core::listing::{Failure as ListFailure, Listing, More, PageRead, Status};
use subspace_issues_core::sync;
use tear_host::{Choice, Failure, Host, HostCtx, Hosts, Test, TestInfo, World, serve_tests};

/// The bug `--plant-bug` turns on.
const BUG: &str = "drop-refused-deferred-more";
/// The bug `--bug-name` can also turn on: a lost connection clears the rows
/// the Offline banner keeps.
const OFFLINE_BUG: &str = "clear-rows-on-network-failure";
/// How long a settled app waits for a change before it counts as quiet.
const QUIET: Duration = Duration::from_millis(3);
/// The most snapshots one pump adopts before it gives up on a feedback loop.
const PUMPS: usize = 32;
/// The HTTP statuses the fixture answers with.
const OK: u16 = 200;
const NOT_FOUND: u16 = 404;
const SERVER_ERROR: u16 = 500;
/// A dropped connection: answered with no HTTP response at all.
const DISCONNECTED: u16 = 0;
/// How long a settle waits for a live re-read, and for the hub to go quiet.
const LIVE: Duration = Duration::from_secs(10);
const SETTLE: Duration = Duration::from_secs(20);
/// The rows in the opened group, the folded group and the search result.
const OPEN_ROWS: u32 = 3;
const FOLDED_ROWS: u32 = 2;
const SEARCH_ROWS: u32 = 1;

/// The list scope a person chooses.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Scope {
    /// One project's issues, grouped by workflow state.
    Project,
    /// Every project's issues, grouped by state type.
    All,
    /// An exact identifier search.
    Search,
}

impl Scope {
    /// The list query the board asks the hub for.
    fn query(self) -> ListQuery {
        match self {
            Scope::Project => ListQuery::new(ListTab::Active).project(Some("SUB")),
            Scope::All => ListQuery::new(ListTab::Active),
            Scope::Search => ListQuery::new(ListTab::Active).search("SUB-9"),
        }
    }

    /// The search text the listing is shaped by.
    const fn search(self) -> &'static str {
        match self {
            Scope::Search => "SUB-9",
            Scope::Project | Scope::All => "",
        }
    }

    /// The tag `observe` shows.
    const fn tag(self) -> &'static str {
        match self {
            Scope::Project => "project",
            Scope::All => "all",
            Scope::Search => "search",
        }
    }
}

/// A group the model acts on, named by where it sits rather than by a key
/// that changes with the scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Group {
    /// The group that starts with a page and a cursor.
    Open,
    /// The group that starts folded, with a count but no rows.
    Folded,
}

/// Why the next list read failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum FailNext {
    /// The connection dropped.
    Network,
    /// The API answered with a server error.
    Server,
}

/// What the model may do.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum HubAction {
    /// Choose a scope. A new scope starts the listing from nothing.
    Open(Scope),
    /// Reload and `r`: the hub reads the list again.
    Reload,
    /// The initiative has no projects: the hub releases its list.
    ClearScope,
    /// Ask for a group's first page.
    Unfold(Group),
    /// Show more at a group's end.
    ShowMore(Group),
    /// Show more, and reload before the hub takes the request: the hub
    /// answers `Later` for the list it was already reading.
    ShowMoreDuringReload(Group),
    /// Unfold a folded group, and reload before the hub takes the first page.
    UnfoldDuringReload(Group),
    /// Fold a group, so its first page stays unread; unfold it to read it.
    Fold(Group, bool),
    /// A live hint: the hub reads the list head again as far as it was paged.
    LiveRead,
    /// The next list read fails.
    FailNext(FailNext),
}

/// What an action did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct HubReply {
    /// The action's tag.
    pub tag: String,
    /// What the hub answered a page request: `queued`, `later`, `nothing`
    /// or, when no page was asked for, `none`.
    pub page: String,
}

impl HubReply {
    /// The reply to an action that asked for no page.
    fn plain(tag: &str) -> Self {
        Self {
            tag: tag.to_owned(),
            page: "none".to_owned(),
        }
    }
}

/// What the fixture served, and what it does next.
#[derive(Debug, Default)]
struct Served {
    /// The next list read's failure, used once.
    fail_next: Option<FailNext>,
    /// Rows `*` the first page and the later pages served per group.
    generation: u32,
}

/// A mutex's contents, even after a panic elsewhere poisoned it.
fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The loopback Subspace API fixture: one project, two state groups, pages
/// by cursor, and the control the model needs to fail a read.
struct Fixture {
    served: Mutex<Served>,
    in_flight: AtomicUsize,
    requests: AtomicUsize,
}

impl Fixture {
    fn new() -> Self {
        Self {
            served: Mutex::new(Served::default()),
            in_flight: AtomicUsize::new(0),
            requests: AtomicUsize::new(0),
        }
    }

    /// Answers one request, counting it while it is in flight.
    fn handle(&self, request: &Request) -> (u16, String) {
        self.in_flight.fetch_add(1, Ordering::SeqCst);
        self.requests.fetch_add(1, Ordering::SeqCst);
        let answer = self.route(request);
        self.in_flight.fetch_sub(1, Ordering::SeqCst);
        answer
    }

    /// The route a fixture request names.
    fn route(&self, request: &Request) -> (u16, String) {
        let path = request.path.split('?').next().unwrap_or_default();
        match path {
            "/api/v1/me" => (OK, me()),
            "/api/v1/projects" => (OK, projects()),
            "/api/v1/projects/SUB/workflow-states" => (OK, workflow_states()),
            "/api/v1/issues/groups" => self.groups(&request.path),
            "/api/v1/issues" => page_for(&request.path),
            _ => (NOT_FOUND, "{}".to_owned()),
        }
    }

    /// The grouped list, or the counts the hub reads beside it.
    fn groups(&self, path: &str) -> (u16, String) {
        if param(path, "limitPerGroup") == Some("0") {
            return (OK, counts());
        }
        let mut served = lock(&self.served);
        if let Some(fail) = served.fail_next.take() {
            return failed(fail);
        }
        served.generation += 1;
        let generation = served.generation;
        if param(path, "q").is_some() {
            return (OK, search_groups(generation));
        }
        if param(path, "project") == Some("SUB") {
            return (OK, project_groups(generation));
        }
        (OK, all_groups(generation))
    }

    /// The generation of the latest list read.
    fn generation(&self) -> u32 {
        lock(&self.served).generation
    }

    /// Fails the next list read.
    fn fail_next(&self, fail: FailNext) {
        lock(&self.served).fail_next = Some(fail);
    }

    /// How many requests the fixture has answered.
    fn requests(&self) -> usize {
        self.requests.load(Ordering::SeqCst)
    }

    /// Whether a failure waits for the next list read.
    fn has_fail_next(&self) -> bool {
        lock(&self.served).fail_next.is_some()
    }

    /// Whether a request is being answered now.
    fn busy(&self) -> bool {
        self.in_flight.load(Ordering::SeqCst) > 0
    }
}

fn failed(fail: FailNext) -> (u16, String) {
    match fail {
        FailNext::Network => (DISCONNECTED, String::new()),
        FailNext::Server => (SERVER_ERROR, "{}".to_owned()),
    }
}

/// A query parameter's value, unescaped enough for the fixture's own names.
fn param<'a>(path: &'a str, key: &str) -> Option<&'a str> {
    let query = path.split_once('?')?.1;
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == key).then_some(value)
    })
}

fn me() -> String {
    r#"{"userId":"me","kind":"human","displayName":"Ada Fixture"}"#.to_owned()
}

fn projects() -> String {
    format!(
        r#"{{"items":[{}],"nextCursor":null}}"#,
        r#"{"id":"project-1","key":"SUB","name":"Fixture project","defaultStateId":"state-1","archivedAt":null}"#
    )
}

fn workflow_states() -> String {
    format!(
        r#"{{"items":[{},{}],"nextCursor":null}}"#,
        state("state-1", "Started", "started", 1),
        state("state-2", "Done", "completed", 2)
    )
}

fn state(id: &str, name: &str, kind: &str, position: u32) -> String {
    format!(
        r#"{{"id":"{id}","projectId":"project-1","name":"{name}","type":"{kind}","position":{position},"isDefault":false}}"#
    )
}

/// A row in the opened group.
fn row(generation: u32, name: &str) -> String {
    format!(
        r#"{{"id":"g{generation}-{name}","identifier":"SUB-{generation}{}","projectId":"project-1","projectKey":"SUB","type":"issue","title":"Fixture issue","summary":"A fixture row.","state":{{"id":"state-1","name":"Started","type":"started"}},"assignee":null,"labels":[],"priority":2,"estimate":null,"dueDate":null,"milestoneId":null,"parentId":null,"blocked":false,"archivedAt":null,"createdAt":"2026-11-01T12:00:00Z","updatedAt":"2026-11-01T12:00:00Z","version":1,"progress":null,"commentCount":0,"todoCounts":{{"total":0,"done":0}},"lastActivityAt":"2026-11-16T12:00:00Z","lastActivity":null,"cycle":null,"relayedCrew":null,"provenance":null}}"#,
        name.trim_start_matches(|c: char| !c.is_ascii_digit())
    )
}

/// The counts read beside the list.
fn counts() -> String {
    r#"{"groupBy":"stateType","groups":[{"stateType":"started","count":3,"items":[]},{"stateType":"completed","count":2,"items":[]}]}"#.to_owned()
}

fn project_groups(generation: u32) -> String {
    grouped(
        "state",
        &[
            group(
                Some("state-1"),
                "started",
                OPEN_ROWS,
                &[row(generation, "r1")],
                Some(&cursor(generation, 'c')),
            ),
            group(Some("state-2"), "completed", FOLDED_ROWS, &[], None),
        ],
    )
}

fn all_groups(generation: u32) -> String {
    grouped(
        "stateType",
        &[
            group(
                None,
                "started",
                OPEN_ROWS,
                &[row(generation, "r1")],
                Some(&cursor(generation, 'c')),
            ),
            group(None, "completed", FOLDED_ROWS, &[], None),
        ],
    )
}

fn search_groups(generation: u32) -> String {
    grouped(
        "state",
        &[group(
            Some("state-1"),
            "started",
            SEARCH_ROWS,
            &[row(generation, "s1")],
            None,
        )],
    )
}

fn grouped(dimension: &str, groups: &[String]) -> String {
    format!(
        r#"{{"groupBy":"{dimension}","groups":[{}]}}"#,
        groups.join(",")
    )
}

fn group(
    state_id: Option<&str>,
    state_type: &str,
    count: u32,
    items: &[String],
    next: Option<&str>,
) -> String {
    let state_id = state_id.map_or_else(String::new, |id| format!(r#""stateId":"{id}","#));
    let next = next.map_or_else(|| "null".to_owned(), |cursor| format!(r#""{cursor}""#));
    format!(
        r#"{{{state_id}"stateType":"{state_type}","count":{count},"items":[{}],"nextCursor":{next}}}"#,
        items.join(",")
    )
}

/// The cursor for a group's next page: `c` for the opened group, `f` for the
/// folded one.
fn cursor(generation: u32, kind: char) -> String {
    format!("g{generation}-{kind}1")
}

/// One group's page, by the generation its cursor names.
fn page_for(path: &str) -> (u16, String) {
    let cursor = param(path, "cursor").unwrap_or_default();
    let generation = cursor
        .strip_prefix('g')
        .and_then(|rest| rest.split_once('-'))
        .and_then(|(digits, _)| digits.parse::<u32>().ok());
    match generation {
        Some(generation) => (OK, page_of(cursor, generation)),
        None => (OK, r#"{"items":[],"nextCursor":null}"#.to_owned()),
    }
}

/// The rows past a group's first page.
fn page_of(cursor: &str, generation: u32) -> String {
    let kind = cursor.chars().last().unwrap_or('c');
    let rows: Vec<String> = match kind {
        'f' => vec![row(generation, "f1"), row(generation, "f2")],
        _ => vec![row(generation, "p1"), row(generation, "p2")],
    };
    format!(r#"{{"items":[{}],"nextCursor":null}}"#, rows.join(","))
}

/// The hub, the listing it feeds, and the model's own bookkeeping.
pub struct HubApp {
    hub: Hub,
    listing: Listing,
    scope: Scope,
    fixture: Arc<Fixture>,
    seen: u64,
    install: Option<(u64, u32)>,
    folded: BTreeSet<String>,
    pending: BTreeSet<String>,
    /// A lost connection must keep the rows the listing showed before it.
    expected_offline: bool,
    bug: Option<String>,
    _mock: Option<Mock>,
}

impl HubApp {
    /// Opens the fixture, the hub and the listing for one trial.
    fn open(bug: Option<String>) -> Result<Self, Failure> {
        let fixture = Arc::new(Fixture::new());
        let handler = {
            let fixture = fixture.clone();
            move |request: &Request| fixture.handle(request)
        };
        let mock = Mock::new(handler);
        let api = format!("{}/api", mock.base_url());
        let client = Client::loopback(&api, None)
            .map_err(|error| Failure::assert("client", format!("{error}")))?
            .without_live();
        let mut app = Self {
            hub: Hub::from_client(client, "Model"),
            listing: Listing::default(),
            scope: Scope::Project,
            fixture: fixture.clone(),
            seen: 0,
            install: None,
            folded: BTreeSet::from(["state-2".to_owned(), "completed".to_owned()]),
            pending: BTreeSet::new(),
            expected_offline: false,
            bug,
            _mock: Some(mock),
        };
        app.activate(Scope::Project);
        Ok(app)
    }

    /// Chooses `scope` as the board does: a new scope starts from nothing.
    fn activate(&mut self, scope: Scope) {
        if scope != self.scope {
            self.scope = scope;
            self.listing.clear();
            self.pending.clear();
        }
        let _ = self.hub.activate(scope.query());
    }

    /// Reads the list again, keeping the listing as the board does on reload.
    fn reload(&mut self) {
        let _ = self.hub.reload(self.scope.query());
    }

    /// The group's key in the open scope.
    fn key(&self, group: Group) -> String {
        match (self.scope, group) {
            (Scope::Project, Group::Open) => "state-1",
            (Scope::Project, Group::Folded) => "state-2",
            (_, Group::Open) => "started",
            (_, Group::Folded) => "completed",
        }
        .to_owned()
    }

    /// Whether `--plant-bug`/`--bug-name` turned `name` on.
    fn planted(&self, name: &str) -> bool {
        self.bug.as_deref() == Some(name)
    }

    /// Records what a network failure must keep, and plants the bug that
    /// clears it. A list the hub has released keeps nothing: a scope change
    /// clears the rows itself.
    fn note_failure(&mut self, snapshot: &HubSnapshot, had_rows: bool) {
        let network = matches!(snapshot.status(), HubStatus::Error(ReadError::Network));
        let keeps_rows = network && snapshot.list_id().is_some();
        if keeps_rows && had_rows {
            self.expected_offline = true;
        }
        if !keeps_rows {
            self.expected_offline = false;
        }
        if keeps_rows && self.planted(OFFLINE_BUG) {
            self.listing.drop_content();
        }
    }

    /// Adopts every snapshot the hub has, in order, and asks for the pages
    /// each one opens.
    fn pump(&mut self) {
        for _ in 0..PUMPS {
            let snapshot = self.hub.snapshot();
            if snapshot.version() == self.seen {
                break;
            }
            self.seen = snapshot.version();
            self.note_install(&snapshot);
            let had_rows = self.listing.groups().is_some();
            let parts = sync::view(&snapshot).into_parts();
            let folded = self.folded.clone();
            let adopted = self.listing.apply_snapshot(
                parts.list,
                self.scope.search(),
                |group| !folded.contains(&group.key),
                |_| None,
            );
            self.note_failure(&snapshot, had_rows);
            for page in adopted.first_pages {
                self.dispatch(page, true);
            }
            if let Some(page) = adopted.next_page {
                self.dispatch(page, false);
            }
            self.note_reads();
        }
    }

    /// Records the fixture generation that produced a new list installation.
    fn note_install(&mut self, snapshot: &HubSnapshot) {
        let Some(list) = snapshot.list_id() else {
            self.install = None;
            return;
        };
        if self.install.is_none_or(|(installed, _)| installed != list) {
            self.install = Some((list, self.fixture.generation()));
        }
    }

    /// Asks the hub for a page the listing opened, and puts back a read the
    /// hub declined.
    fn dispatch(&mut self, page: PageRead, first: bool) {
        let answer = self.hub.load_more(page.index, page.list);
        match answer {
            Ok(PageRequest::Queued) => {}
            Ok(PageRequest::Later) => self.decline(page, first),
            Ok(PageRequest::Nothing) | Err(_) => {
                self.listing.refuse_page(&page.group, first, false);
            }
        }
    }

    /// Puts a declined read back, so it is read once the list settles. The
    /// planted bug drops the refusal, as the board did before #265, so the
    /// group is never read again; the model still expects the read it asked
    /// for.
    fn decline(&mut self, page: PageRead, first: bool) {
        if !self.planted(BUG) {
            self.listing.refuse_page(&page.group, first, true);
        }
        self.pending.insert(page.group);
    }

    /// Forgets expectations the settled listing has met: a declined read is
    /// met once its group is reading or read, and forgotten with its group.
    fn note_reads(&mut self) {
        let groups = self.listing.groups().unwrap_or_default().to_vec();
        self.pending.retain(|key| {
            groups
                .iter()
                .find(|group| group.key == *key)
                .is_some_and(|group| matches!(group.more, More::Unread | More::Available))
        });
    }

    /// Whether the hub has nothing left to read: no request in flight, no
    /// list read, no page read, and no list started but not yet read.
    fn quiet(&self) -> bool {
        let snapshot = self.hub.snapshot();
        let pages = (0..snapshot.list().map_or(0, |list| list.groups.len()))
            .any(|index| snapshot.page_loading(index));
        !self.fixture.busy()
            && !snapshot.list_loading()
            && !pages
            && !matches!(snapshot.status(), HubStatus::Loading)
    }

    /// The action's page outcome, as `HubReply` names it.
    fn page_reply(&mut self, action: HubAction) -> HubReply {
        match action {
            HubAction::Unfold(group) => {
                let key = self.unfold(group);
                let page = self.listing.read_first_page(&key);
                self.answer_page(page, "unfold")
            }
            HubAction::ShowMore(group) => {
                let key = self.key(group);
                let page = self.listing.read_more(&key);
                self.answer_page(page, "show-more")
            }
            HubAction::ShowMoreDuringReload(group) => self.more_during_reload(group),
            HubAction::UnfoldDuringReload(group) => self.unfold_during_reload(group),
            _ => HubReply::plain(action.tag()),
        }
    }

    /// Answers one page read and reports what the hub said.
    fn answer_page(&mut self, page: Option<PageRead>, tag: &str) -> HubReply {
        let Some(page) = page else {
            return HubReply::plain(tag);
        };
        let answer = self.hub.load_more(page.index, page.list);
        HubReply {
            tag: tag.to_owned(),
            page: page_name(answer, &mut self.listing, page),
        }
    }

    /// Show more, then reload before the hub takes the request.
    fn more_during_reload(&mut self, group: Group) -> HubReply {
        let key = self.key(group);
        let Some(page) = self.listing.read_more(&key) else {
            return HubReply::plain("show-more-during-reload");
        };
        self.reload();
        let answer = self.hub.load_more(page.index, page.list);
        let later = answer.is_ok_and(|answer| answer == PageRequest::Later);
        if later {
            self.decline(page, false);
        }
        HubReply {
            tag: "show-more-during-reload".to_owned(),
            page: if later {
                "later".to_owned()
            } else {
                "queued".to_owned()
            },
        }
    }

    /// Unfold, then reload before the hub takes the first page.
    fn unfold_during_reload(&mut self, group: Group) -> HubReply {
        let key = self.unfold(group);
        let Some(page) = self.listing.read_first_page(&key) else {
            return HubReply::plain("unfold-during-reload");
        };
        self.reload();
        let answer = self.hub.load_more(page.index, page.list);
        let later = answer.is_ok_and(|answer| answer == PageRequest::Later);
        if later {
            self.decline(page, true);
        }
        HubReply {
            tag: "unfold-during-reload".to_owned(),
            page: if later {
                "later".to_owned()
            } else {
                "queued".to_owned()
            },
        }
    }
}

/// What the hub answered a page read, after putting a refusal back.
fn page_name(
    answer: Result<PageRequest, subspace_api_client::hub::HubError>,
    listing: &mut Listing,
    page: PageRead,
) -> String {
    match answer {
        Ok(PageRequest::Queued) => "queued".to_owned(),
        Ok(PageRequest::Later) => {
            listing.refuse_page(&page.group, false, true);
            "later".to_owned()
        }
        Ok(PageRequest::Nothing) | Err(_) => {
            listing.refuse_page(&page.group, false, false);
            "nothing".to_owned()
        }
    }
}

impl HubAction {
    /// The action's tag, for replies and recordings.
    const fn tag(self) -> &'static str {
        match self {
            HubAction::Open(_) => "open",
            HubAction::Reload => "reload",
            HubAction::ClearScope => "clear-scope",
            HubAction::Unfold(_) => "unfold",
            HubAction::ShowMore(_) => "show-more",
            HubAction::ShowMoreDuringReload(_) => "show-more-during-reload",
            HubAction::UnfoldDuringReload(_) => "unfold-during-reload",
            HubAction::Fold(..) => "fold",
            HubAction::LiveRead => "live-read",
            HubAction::FailNext(_) => "fail-next",
        }
    }
}

/// The host that opens one hub and listing per trial.
pub struct HubHost;

impl Host for HubHost {
    type App = HubApp;
    type Action = HubAction;
    type Reply = HubReply;
    type Snap = HubState;

    fn open(&self, ctx: &HostCtx) -> Result<HubApp, Failure> {
        HubApp::open(ctx.bug.clone())
    }

    fn act(
        &self,
        app: &mut HubApp,
        action: HubAction,
        _ctx: &HostCtx,
    ) -> Result<HubReply, Failure> {
        Ok(app.apply(action))
    }

    fn observe(&self, app: &HubApp, _ctx: &HostCtx) -> Option<HubState> {
        Some(app.state())
    }

    /// Waits until the hub has read everything it queued and the listing has
    /// adopted it, pumping the snapshots the reads install.
    fn settle(&self, app: &mut HubApp, _ctx: &HostCtx) -> Result<(), String> {
        let deadline = Instant::now() + SETTLE;
        let mut last = (app.hub.version(), app.fixture.requests());
        let mut since = Instant::now();
        while Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(1));
            let now = (app.hub.version(), app.fixture.requests());
            if now != last || !app.quiet() {
                last = now;
                since = Instant::now();
                continue;
            }
            if since.elapsed() < QUIET {
                continue;
            }
            let adopted = last;
            app.pump();
            if (app.hub.version(), app.fixture.requests()) == adopted {
                return Ok(());
            }
            last = (app.hub.version(), app.fixture.requests());
            since = Instant::now();
        }
        Err("the hub did not settle".to_owned())
    }
}

impl HubApp {
    /// Carries one action out, pumping the listing after it.
    fn apply(&mut self, action: HubAction) -> HubReply {
        let reply = match action {
            HubAction::Open(scope) => {
                self.activate(scope);
                HubReply::plain("open")
            }
            HubAction::Reload => {
                self.reload();
                HubReply::plain("reload")
            }
            HubAction::ClearScope => {
                self.hub.clear_project_scope();
                self.listing.clear();
                self.pending.clear();
                HubReply::plain("clear-scope")
            }
            HubAction::Fold(group, folded) => {
                let key = self.key(group);
                if folded {
                    self.folded.insert(key);
                } else {
                    self.folded.remove(&key);
                }
                HubReply::plain("fold")
            }
            HubAction::LiveRead => {
                self.live_read();
                HubReply::plain("live-read")
            }
            HubAction::FailNext(fail) => {
                self.fixture.fail_next(fail);
                HubReply::plain("fail-next")
            }
            HubAction::Unfold(_)
            | HubAction::ShowMore(_)
            | HubAction::ShowMoreDuringReload(_)
            | HubAction::UnfoldDuringReload(_) => self.page_reply(action),
        };
        self.pump();
        reply
    }

    /// Unfolds a group, so a read the hub declines is open to the next
    /// snapshot that shows it.
    fn unfold(&mut self, group: Group) -> String {
        let key = self.key(group);
        self.folded.remove(&key);
        key
    }

    /// Reads the list head again, as a live hint does, and waits for the new
    /// installation so the next step sees it whatever the thread order.
    fn live_read(&mut self) {
        let before = self.hub.snapshot().list_id();
        self.hub.reread_list_for_test();
        let deadline = Instant::now() + LIVE;
        while Instant::now() < deadline {
            if self.hub.snapshot().list_id() != before {
                return;
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// What the model sees of the hub and listing.
    fn state(&self) -> HubState {
        let groups = self.listing.groups().unwrap_or_default();
        HubState {
            scope: self.scope.tag().to_owned(),
            list: self.listing.groups().is_some(),
            groups: groups
                .iter()
                .map(|group| GroupState {
                    key: group.key.clone(),
                    more: format!("{:?}", group.more).to_lowercase(),
                    rows: group.rows.len() as u32,
                })
                .collect(),
            failure: failure_name(&self.listing),
        }
    }
}

/// One group as the board draws it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct GroupState {
    pub key: String,
    pub more: String,
    pub rows: u32,
}

/// The hub and listing at rest, as recordings and the viewer show them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct HubState {
    pub scope: String,
    pub list: bool,
    pub groups: Vec<GroupState>,
    pub failure: Option<String>,
}

/// The failure shown for the list, if any, as the model names it.
fn failure_name(listing: &Listing) -> Option<String> {
    match listing.status() {
        Status::Idle | Status::Loading => None,
        Status::Failed(ListFailure::Offline) => Some("offline".to_owned()),
        Status::Failed(other) => Some(format!("{other:?}")),
    }
}

/// The model's test: the rules the hub's list and paging must keep.
pub struct HubTest;

impl Test for HubTest {
    type State = ();
    type Action = HubAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "hub-listing".to_owned(),
            description: Some(
                "The Issues hub's list and Show more paging across reloads, scopes and failures"
                    .to_owned(),
            ),
            max_steps: Some(20),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["hub".to_owned()],
            concurrency: None,
            allow_pending: None,
            processes: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("hub", HubHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<HubAction>> {
        let app = w.app::<HubApp>("hub");
        choices_for(app.fixture.has_fail_next(), app.listing.groups().is_some())
    }

    fn act(&self, w: &mut World<'_, ()>, action: HubAction) -> Result<(), Failure> {
        w.send("hub", action);
        Ok(())
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        let app = w.app::<HubApp>("hub");
        check_no_stuck_loading(&app.listing)?;
        check_deferred_read(app)?;
        check_rows_belong_to_installation(app)?;
        check_offline_keeps_rows(app)?;
        check_other_failures_clear(&app.listing)
    }
}

/// The choices every step offers.
fn base_choices() -> Vec<Choice<HubAction>> {
    vec![
        Choice::exact(HubAction::Reload).weight(2),
        Choice::exact(HubAction::Open(Scope::All)),
        Choice::exact(HubAction::Open(Scope::Project)),
        Choice::exact(HubAction::Open(Scope::Search)),
        Choice::exact(HubAction::ShowMore(Group::Open)).weight(3),
        Choice::exact(HubAction::Unfold(Group::Folded)).weight(2),
        Choice::exact(HubAction::ShowMoreDuringReload(Group::Open)).weight(2),
        Choice::exact(HubAction::UnfoldDuringReload(Group::Folded)),
        Choice::exact(HubAction::Fold(Group::Folded, true)),
        Choice::exact(HubAction::Fold(Group::Folded, false)),
        Choice::exact(HubAction::FailNext(FailNext::Server)),
        Choice::exact(HubAction::ClearScope),
    ]
}

/// The choices for a hub, as the model's next step: one failure waits at a
/// time, and a live read needs a list to re-read.
fn choices_for(has_fail_next: bool, has_list: bool) -> Vec<Choice<HubAction>> {
    let extra = [
        (!has_fail_next).then_some(HubAction::FailNext(FailNext::Network)),
        (!has_fail_next && has_list).then_some(HubAction::LiveRead),
    ];
    let mut choices = base_choices();
    choices.extend(extra.into_iter().flatten().map(Choice::exact));
    choices
}

/// No group is left reading once the hub is quiet.
fn check_no_stuck_loading(listing: &Listing) -> Result<(), Failure> {
    let Some(group) = listing
        .groups()
        .unwrap_or_default()
        .iter()
        .find(|group| group.more == More::Loading)
    else {
        return Ok(());
    };
    Err(Failure::assert(
        "no-stuck-loading",
        format!("{} was still loading once the hub was quiet", group.key),
    ))
}

/// A page the hub declined is read again once the list settles; one still
/// waiting is one the board dropped.
fn check_deferred_read(app: &HubApp) -> Result<(), Failure> {
    let Some(key) = app.pending.iter().next() else {
        return Ok(());
    };
    Err(Failure::assert(
        "deferred-more-read",
        format!("{key} was declined and never read again"),
    ))
}

/// Every shown row came from the read that installed the list.
fn check_rows_belong_to_installation(app: &HubApp) -> Result<(), Failure> {
    let Some((_, generation)) = app.install else {
        return Ok(());
    };
    let prefix = format!("g{generation}-");
    let stale = app
        .listing
        .groups()
        .unwrap_or_default()
        .iter()
        .flat_map(|group| &group.rows)
        .find(|row| !row.fields.id.starts_with(&prefix));
    let Some(row) = stale else {
        return Ok(());
    };
    Err(Failure::assert(
        "own-installation",
        format!(
            "{} was read for another list than the one installed ({prefix}*)",
            row.fields.id
        ),
    ))
}

/// A lost connection keeps the rows shown before it, under the banner.
fn check_offline_keeps_rows(app: &HubApp) -> Result<(), Failure> {
    let Some(why) = offline_problem(
        app.expected_offline,
        app.listing.groups().is_some(),
        app.listing.offline().is_some(),
    ) else {
        return Ok(());
    };
    Err(Failure::assert("offline-keeps-rows", why))
}

/// A lost connection that cleared or un-bannered the rows it keeps.
fn offline_problem(expected: bool, has_rows: bool, keeping: bool) -> Option<String> {
    (expected && (!has_rows || !keeping))
        .then(|| "a lost connection dropped the rows it keeps".to_owned())
}

/// Every failure but a lost connection clears the rows.
fn check_other_failures_clear(listing: &Listing) -> Result<(), Failure> {
    let Some(why) = cleared_problem(listing) else {
        return Ok(());
    };
    Err(Failure::assert("failure-clears-rows", why))
}

/// A failure that kept the rows it must clear.
fn cleared_problem(listing: &Listing) -> Option<String> {
    let Status::Failed(failure) = listing.status() else {
        return None;
    };
    (*failure != ListFailure::Offline && listing.groups().is_some())
        .then(|| format!("{failure:?} left rows on screen"))
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(HubTest)];
    if let Err(error) = serve_tests(tests) {
        eprintln!("hub listing host error: {error}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_fixture_serves_a_project_scope_with_a_cursor_and_a_folded_group() {
        let fixture = Fixture::new();
        let (status, body) =
            fixture.groups("/api/v1/issues/groups?project=SUB&groupBy=state&limitPerGroup=25");
        assert_eq!(status, 200);
        assert!(body.contains(r#""stateId":"state-1""#));
        assert!(body.contains(r#""nextCursor":"g1-c1""#));
        assert!(body.contains(r#""stateId":"state-2""#));
    }

    #[test]
    fn a_page_is_served_by_its_cursor_generation() {
        let page = page_for("/api/v1/issues?cursor=g7-c1&limit=50");
        assert_eq!(page.0, 200);
        assert!(page.1.contains("g7-p1"));
        assert!(!page.1.contains("g1-p1"));
    }

    #[test]
    fn a_failed_read_does_not_advance_the_generation() {
        let fixture = Fixture::new();
        fixture.fail_next(FailNext::Server);
        assert_eq!(fixture.groups("/api/v1/issues/groups?project=SUB").0, 500);
        assert_eq!(fixture.generation(), 0);
        assert_eq!(fixture.groups("/api/v1/issues/groups?project=SUB").0, 200);
        assert_eq!(fixture.generation(), 1);
    }

    #[test]
    fn the_model_asks_one_host() {
        assert_eq!(HubTest.hosts().names(), ["hub"]);
    }
}
