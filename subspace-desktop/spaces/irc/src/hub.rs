//! One process-wide owner of the IRC runtime and the state it reports,
//! independent of product windows, so connections and notifications stay
//! up while the board is hidden.

use std::collections::HashMap;
use std::sync::mpsc::Receiver;
use std::time::Duration;

use chrono::{DateTime, Utc};
use gpui_kit::{App, AppContext as _, Context, Entity, Global, Subscription, Task};
use subspace_api_client::initiatives::Catalog;
use subspace_client_irc::{BufferKey, Command, Event, NetworkConfig, NetworkId, Runtime, Update};
use subspace_framework::dashboard::{Services, full_text_service, notifications, prefs};

use crate::config::{self, Settings};
use crate::initiatives::{InitiativeIrc, loopback_fixture};
use crate::issues::{self, IssueReferences};
use crate::pull_requests::{self, PullRequestReferences};
use crate::state::{Attention, DIRECTORY_CACHE, Directories, IrcState, REMOVED_KEY, Removed};
use crate::{agent_tools, notice, store};

/// Lines asked for around a message that is not held.
const AROUND: u16 = 50;

mod account;
pub(crate) mod attention;
pub(crate) mod audit;
pub(crate) mod briefings;
mod captain_notifications;
mod configuration;
mod persist;
mod running;

/// How often the UI drains runtime events.
const DRAIN_INTERVAL: Duration = Duration::from_millis(50);

pub(crate) struct Process(pub Entity<Hub>);
impl Global for Process {}

/// Where commands go: the live runtime, or a list a test reads back.
enum Outbox {
    Runtime(Runtime),
    #[cfg(test)]
    Recorded(Vec<Command>),
}

pub(crate) struct Hub {
    pub state: IrcState,
    pub briefings: briefings::Feed,
    pub comms: crate::comms::Inbox,
    pub initiatives: InitiativeIrc,
    outbox: Outbox,
    /// The buffer open in a visible, active board, which reads as it arrives.
    visible: Option<BufferKey>,
    /// Notification targets and buffer-scoped notify revisions.
    delivery: Delivery,
    /// The settings the runtime and state follow: the saved ones and the
    /// account's networks.
    applied: Settings,
    /// The settings saved in the board's file.
    pub(crate) saved: Settings,
    /// The networks the signed-in account brings.
    pub(crate) managed: crate::managed::Managed,
    /// The networks the runtime was last configured with: the settings
    /// without the channels the user left.
    running: Vec<NetworkConfig>,
    /// The removals as last written to the state file.
    saved_removed: String,
    /// Agent tool calls of this process, answered on each drain.
    tools: Option<Receiver<agent_tools::Request>>,
    /// Keeping messages: the store, the restore and requests around a line.
    pub recall: persist::Recall,
    /// Issue references: the contract's scope and the answers shown.
    pub issues: IssueReferences,
    pub pull_requests: PullRequestReferences,
    pub decision_support: crate::decision_references::Support,
    /// Which message keeps each reference's tile, per conversation.
    pub tiles: crate::tiles::Sessions,
    /// Clock sampled by the existing drain timer, never by tile rendering.
    pub now: DateTime<Utc>,
    pub uploads: crate::uploads::cache::References,
    /// What the Fleet API says of each fleet a Channels view shows, by
    /// fleet id, for the conversations' headers: the union of
    /// [`Self::fleet_views`], which each view keeps current.
    pub fleets: crate::live::Lives,
    /// Message reactions, reaction support per network and refusals.
    pub reactions: subspace_irc_core::reactions::Reactions,
    /// The API client tracker commands and message actions write with.
    pub tracker: crate::tracker::Link,
    /// Each view's share of [`Self::fleets`], by the view's entity id.
    pub fleet_views: crate::live::Shares,
    captain_notifications: captain_notifications::Monitor,
    _timer: Option<Task<()>>,
    _settings: Option<Subscription>,
}

/// On-screen conversations, notification targets, and notify revisions.
#[derive(Default)]
struct Delivery {
    shown: Vec<BufferKey>,
    targets: Vec<BufferKey>,
    revisions: NotifyRevisions,
}

/// Tracks buffer-scoped vs global notifications so open conversations skip
/// redundant syncs when only unrelated buffers change.
#[derive(Default)]
struct NotifyRevisions {
    scoped_epoch: u64,
    global_epoch: u64,
    buffers: HashMap<BufferKey, u64>,
}

impl NotifyRevisions {
    fn stamp(&self, buffer: &BufferKey) -> (u64, u64, u64) {
        (
            self.scoped_epoch,
            self.global_epoch,
            self.buffers.get(buffer).copied().unwrap_or(0),
        )
    }

    fn bump_buffers(&mut self, buffers: &[BufferKey]) {
        self.scoped_epoch += 1;
        for key in buffers {
            *self.buffers.entry(key.clone()).or_insert(0) += 1;
        }
    }

    fn bump_global(&mut self) {
        self.global_epoch += 1;
    }
}

impl Hub {
    /// The fleet roles on `network`, from the initiatives catalogue.
    pub(crate) fn roster(
        &self,
        network: &NetworkId,
        cx: &App,
    ) -> std::rc::Rc<crate::fleet::Roster> {
        self.initiatives.roster(&self.applied.networks, network, cx)
    }
}

/// Starts the runtime with the configured networks; once per process.
pub(crate) fn start(cx: &mut App) {
    if cx.has_global::<Process>() {
        return;
    }
    let settings = config::load(cx);
    let removed = Removed::decode(prefs::get(cx, REMOVED_KEY).as_deref());
    let runtime = Runtime::start();
    let link = full_text_service(cx).map(store::Link::new);
    let initiatives = InitiativeIrc::new(Catalog::shared(cx), loopback_fixture());
    let hub = cx.new(|cx| {
        let mut hub = Hub::new(&settings, removed, Outbox::Runtime(runtime), initiatives);
        hub.managed = crate::managed::Managed::new(crate::managed::device(cx));
        if let Some(link) = &link {
            // Other people's account networks stay stored but out of search.
            let _ = link
                .service
                .set_hidden(crate::ID, hub.managed.search_rule());
        }
        hub.state.directories = cached_directories(&settings);
        hub.tools = Some(agent_tools::open());
        hub.uploads.session.connect();
        hub.recall.persist = link.map(persist::Persist::new);
        hub._settings = Some(follow_settings(cx));
        hub.follow_initiatives(cx);
        hub.begin(cx);
        hub._timer = Some(cx.spawn(async |entity, cx| {
            loop {
                cx.background_executor().timer(DRAIN_INTERVAL).await;
                if entity.update(cx, |hub: &mut Hub, cx| hub.tick(cx)).is_err() {
                    break;
                }
            }
        }));
        hub
    });
    cx.set_global(Process(hub.clone()));
    issues::attach(&hub, cx);
    pull_requests::attach(&hub, cx);
}

/// Disconnects every network: dropping the runtime ends its connections.
pub(crate) fn stop(cx: &mut App) {
    agent_tools::close();
    if let Some(hub) = entity(cx) {
        hub.update(cx, |hub, cx| {
            hub.flush_final(cx);
            hub.uploads.clear(cx);
        });
    }
    if cx.has_global::<Process>() {
        cx.remove_global::<Process>();
    }
}

pub(crate) fn entity(cx: &App) -> Option<Entity<Hub>> {
    cx.try_global::<Process>().map(|process| process.0.clone())
}

/// The channel lists of the last run, for the configured networks, which
/// show at once.
fn cached_directories(settings: &Settings) -> Directories {
    let mut cached = Directories::decode(prefs::read_cache(DIRECTORY_CACHE).as_deref());
    cached.retain(&settings.networks);
    cached
}

/// Writes the channel lists to their cache file when they changed. A test
/// hub, without a runtime, keeps them in memory only.
fn save_directories(hub: &mut Hub, cx: &App) {
    let live = matches!(hub.outbox, Outbox::Runtime(_));
    if hub.state.directories.take_changed() && live {
        prefs::write_cache(DIRECTORY_CACHE, hub.state.directories.encode(), cx);
    }
}

/// Settings saves the board's settings into the `Services` config; the hub
/// applies them without a restart.
fn follow_settings(cx: &mut Context<Hub>) -> Subscription {
    cx.observe_global::<Services>(|hub, cx| {
        let settings = config::load(cx);
        hub.apply(settings, cx);
    })
}

/// What an agent tool hears while Channels is closed.
fn closed_to_tools() -> String {
    format!(
        "Channels is off: the signed-in person is not a member of any initiative yet. An administrator adds them in {}.",
        subspace_api_client::service_name()
    )
}

/// A hub with no runtime that records the commands it would send, with the
/// removals saved in the state file, as at startup.
#[cfg(test)]
pub(crate) fn install_for_test(settings: &Settings, cx: &mut App) -> Entity<Hub> {
    install_recorded(settings, None, cx)
}

/// [`install_for_test`] as a running hub starts where the API may serve
/// initiative channels: it reads the memberships with `read` and holds the
/// networks until that read settles.
#[cfg(test)]
pub(crate) fn install_awaiting_read_for_test(
    settings: &Settings,
    read: impl FnOnce(&mut Catalog, &mut gpui_kit::Context<Catalog>) + 'static,
    cx: &mut App,
) -> Entity<Hub> {
    install_recorded(settings, Some(Box::new(read)), cx)
}

#[cfg(test)]
type TestRead = Box<dyn FnOnce(&mut Catalog, &mut gpui_kit::Context<Catalog>)>;

#[cfg(test)]
fn install_recorded(settings: &Settings, read: Option<TestRead>, cx: &mut App) -> Entity<Hub> {
    let removed = Removed::decode(prefs::get(cx, REMOVED_KEY).as_deref());
    let initiatives = InitiativeIrc::new(Catalog::shared(cx), true);
    let hub = cx.new(|cx| {
        let mut hub = Hub::new(settings, removed, Outbox::Recorded(Vec::new()), initiatives);
        hub._settings = Some(follow_settings(cx));
        hub.follow_initiatives(cx);
        if let Some(read) = read {
            hub.await_first_read(true, read, cx);
        }
        hub.begin(cx);
        hub
    });
    cx.set_global(Process(hub.clone()));
    hub
}

/// [`install_for_test`] keeping messages in `service`, which restores the
/// stored buffers before the runtime is configured.
#[cfg(test)]
pub(crate) fn install_with_store_for_test(
    settings: &Settings,
    service: subspace_framework::dashboard::full_text::Service,
    cx: &mut App,
) -> Entity<Hub> {
    let removed = Removed::decode(prefs::get(cx, REMOVED_KEY).as_deref());
    let initiatives = InitiativeIrc::new(Catalog::shared(cx), true);
    let hub = cx.new(|cx| {
        let mut hub = Hub::new(settings, removed, Outbox::Recorded(Vec::new()), initiatives);
        let _ = service.set_hidden(crate::ID, hub.managed.search_rule());
        hub.recall.persist = Some(persist::Persist::new(store::Link::new(service)));
        hub._settings = Some(follow_settings(cx));
        hub.follow_initiatives(cx);
        hub.begin(cx);
        hub
    });
    cx.set_global(Process(hub.clone()));
    hub
}

impl Hub {
    /// The hub for `settings`, keeping the removals of an earlier run out of
    /// the list and the runtime from joining the channels the user left.
    fn new(
        settings: &Settings,
        removed: Removed,
        outbox: Outbox,
        initiatives: InitiativeIrc,
    ) -> Self {
        let saved_removed = removed.encode();
        let running = running::initial(&settings.networks, &removed);
        let state =
            IrcState::with_removals(&settings.networks, settings.highlights.clone(), removed);
        Self {
            state,
            comms: Default::default(),
            briefings: Default::default(),
            initiatives,
            outbox,
            visible: None,
            delivery: Default::default(),
            applied: settings.clone(),
            saved: settings.clone(),
            managed: Default::default(),
            running: Vec::new(),
            saved_removed,
            tools: None,
            recall: persist::Recall::waiting(running),
            issues: IssueReferences::default(),
            pull_requests: PullRequestReferences::default(),
            decision_support: Default::default(),
            tiles: crate::tiles::Sessions::default(),
            now: Utc::now(),
            captain_notifications: Default::default(),
            uploads: Default::default(),
            fleets: Default::default(),
            reactions: Default::default(),
            tracker: Default::default(),
            fleet_views: Default::default(),
            _timer: None,
            _settings: None,
        }
    }

    /// Removes a channel or private conversation from the list and saves
    /// that, so it stays out after a restart.
    pub fn remove(&mut self, buffer: &BufferKey, cx: &mut Context<Self>) {
        if self.state.remove(buffer) {
            self.recall.forget(buffer);
            self.reactions.forget(buffer);
            self.tiles.forget(buffer);
            self.comms.refresh(&self.state);
            self.save_removed(cx);
            notify_buffers(self, std::slice::from_ref(buffer), cx);
        }
    }

    /// Writes the removals to the state file when they changed.
    fn save_removed(&mut self, cx: &mut App) {
        let text = self.state.removed().encode();
        if text != self.saved_removed {
            prefs::set(cx, REMOVED_KEY, text.clone());
            self.saved_removed = text;
        }
    }

    /// Sends `command` to the runtime, unless it is for an account network
    /// whose account is no longer the one signed in, or for any network
    /// while Channels is closed.
    pub fn send(&mut self, command: Command) -> bool {
        if command
            .network()
            .is_some_and(|network| self.initiatives.closed() || !self.managed.admits(network))
        {
            return false;
        }
        match &mut self.outbox {
            Outbox::Runtime(runtime) => runtime.try_send(command),
            #[cfg(test)]
            Outbox::Recorded(sent) => {
                sent.push(command);
                true
            }
        }
    }

    /// Commands a test hub recorded, oldest first.
    #[cfg(test)]
    pub fn sent(&self) -> &[Command] {
        match &self.outbox {
            Outbox::Recorded(sent) => sent,
            Outbox::Runtime(_) => &[],
        }
    }

    fn tick(&mut self, cx: &mut Context<Self>) {
        if !self.delivery.shown.is_empty() && self.uploads.has_cards() {
            self.uploads.demand.activate();
        }
        // A visible conversation can be read while another window has focus.
        if subspace_api_client::has_backend()
            && subspace_api_client::backend() == subspace_api_client::Backend::Subspace
        {
            self.decision_support
                .probe(subspace_api_client::Client::new, cx);
        }
        crate::uploads::session::refresh(self, cx);
        self.serve_tools(cx);
        let updates = match &self.outbox {
            Outbox::Runtime(runtime) => runtime.drain_updates(),
            #[cfg(test)]
            Outbox::Recorded(_) => Vec::new(),
        };
        let now = Utc::now();
        if crate::thread::references::new_interval(self.now, now) {
            notify_global(self, cx);
        }
        self.now = now;
        receive(self, updates, now, cx);
        self.flush_store(false, cx);
        captain_notifications::tick(self, cx);
        briefings::tick(self, cx);
        crate::managed::tick(self, cx);
    }

    /// Answers the agent tool calls that arrived since the last drain,
    /// once an account change has stopped that account's networks.
    pub fn serve_tools(&mut self, cx: &mut Context<Self>) {
        crate::managed::fence(self, cx);
        let requests: Vec<agent_tools::Request> = self
            .tools
            .as_ref()
            .map(|tools| tools.try_iter().collect())
            .unwrap_or_default();
        if requests.is_empty() {
            return;
        }
        if self.initiatives.closed() {
            let refusal = closed_to_tools();
            for request in requests {
                agent_tools::refuse(request, &refusal);
            }
            return;
        }
        let (initiatives, networks) = (&self.initiatives, &self.applied.networks);
        let app: &App = cx;
        let agents = |network: &NetworkId, nick: &str| {
            let roster = initiatives.roster(networks, network, app);
            crate::compose::AgentNotice::refusing(&roster, nick, |_| false)
                .map(|notice| notice.words())
        };
        let state = &mut self.state;
        let commands: Vec<Command> = requests
            .into_iter()
            .flat_map(|request| agent_tools::serve(state, request, &agents))
            .collect();
        for command in commands {
            self.send(command);
        }
        notify_global(self, cx);
    }

    /// Takes agent tool calls from `requests`, as a test's own link sends them.
    #[cfg(test)]
    pub fn take_tools(&mut self, requests: Receiver<agent_tools::Request>) {
        self.tools = Some(requests);
    }

    /// Applies `events` in order, reads the visible buffer, raises
    /// notifications for the others and notifies observers once. An account
    /// change first stops that account's networks, and their events are
    /// dropped unread.
    pub fn ingest(&mut self, events: Vec<Event>, now: DateTime<Utc>, cx: &mut Context<Self>) {
        crate::managed::fence(self, cx);
        let events: Vec<Event> = events
            .into_iter()
            .filter(|event| self.managed.admits(event.network()))
            .collect();
        let scoped = scoped_buffers(&events);
        let stored = match self.recall.persist {
            Some(_) => persist::stored_lines(&events),
            None => Vec::new(),
        };
        self.recall.answered(&events);
        let attention: Vec<Attention> = events
            .into_iter()
            .filter_map(|event| {
                let represented = matches!(&event, Event::Line(line) if self.silent_line(line, cx));
                self.apply_event(event, now, cx).filter(|_| !represented)
            })
            .collect();
        let typing_expired = self.state.expire_typing(now);
        self.recall.keep(&self.state, stored);
        self.recall.keep_endings(&mut self.state);
        self.comms.refresh(&self.state);
        let read = self.read_visible();
        self.save_removed(cx);
        save_directories(self, cx);
        for item in attention {
            if !self.in_view(&item.buffer) && !audit::is_fleet_audit(self, &item.buffer, cx) {
                self.raise(&item, cx);
            }
        }
        match scoped {
            Some(mut buffers) if !typing_expired => {
                if let Some(buffer) = read {
                    buffers.push(buffer);
                }
                notify_buffers(self, &buffers, cx);
            }
            _ => notify_global(self, cx),
        }
    }

    fn apply_event(&mut self, event: Event, now: DateTime<Utc>, cx: &App) -> Option<Attention> {
        if let Event::Sent { id, result, .. } = &event
            && self.captain_notifications.answered(*id, result)
        {
            return None;
        }
        if matches!(
            &event,
            Event::Status {
                status: subspace_client_irc::ConnectionStatus::Connected { .. },
                ..
            }
        ) {
            let roster = self.roster(event.network(), cx);
            for fleet in roster.fleets() {
                self.briefings.resync(&fleet.id);
            }
        }
        self.state.apply(event, now)
    }

    fn in_view(&self, buffer: &BufferKey) -> bool {
        self.visible.as_ref() == Some(buffer) || self.delivery.shown.contains(buffer)
    }

    /// Asks the shell to post `item`: who and where, on which network.
    fn raise(&mut self, item: &Attention, cx: &mut Context<Self>) {
        let target = self.target(&item.buffer);
        let network = self
            .state
            .network(&item.buffer.network)
            .map_or("", |network| network.name.as_str());
        let notice = notice::notice(item, network);
        notifications::request(crate::ID, target, notice, cx);
    }

    /// The buffer the user is reading and the conversations on screen; `None`
    /// and none when the board, its panel or the window is not in front.
    pub fn set_visible(
        &mut self,
        buffer: Option<BufferKey>,
        shown: Vec<BufferKey>,
        cx: &mut Context<Self>,
    ) {
        if self.visible == buffer && self.delivery.shown == shown {
            return;
        }
        self.state
            .switch_unread(self.visible.as_ref(), buffer.as_ref());
        self.visible = buffer;
        self.delivery.shown = shown;
        self.read_visible();
        notify_global(self, cx);
    }

    /// Marks everything in `buffer` read, here and on the server.
    pub fn mark_buffer_read(&mut self, buffer: &BufferKey, cx: &mut Context<Self>) {
        if let Some(time) = self.state.mark_read(buffer) {
            self.send(Command::MarkRead {
                buffer: buffer.clone(),
                time,
            });
            notify_buffers(self, std::slice::from_ref(buffer), cx);
        }
    }

    fn read_visible(&mut self) -> Option<BufferKey> {
        let key = self.visible.clone()?;
        let time = self.state.mark_read(&key)?;
        self.send(Command::MarkRead {
            buffer: key.clone(),
            time,
        });
        Some(key)
    }

    fn target(&mut self, buffer: &BufferKey) -> u64 {
        let index = match self
            .delivery
            .targets
            .iter()
            .position(|known| known == buffer)
        {
            Some(index) => index,
            None => {
                self.delivery.targets.push(buffer.clone());
                self.delivery.targets.len() - 1
            }
        };
        index as u64 + 1
    }

    /// Asks for the lines around a message the buffer does not hold, such
    /// as a search result older than what restored.
    pub fn load_around(&mut self, navigation: &store::Navigation) {
        let buffer = navigation.buffer();
        self.send(Command::LoadAround {
            buffer: buffer.clone(),
            id: navigation.msgid.clone(),
            time: navigation.time,
            limit: AROUND,
        });
        self.recall.await_around(buffer);
    }

    /// The buffer a notification click names.
    pub fn resolve(&self, target: u64) -> Option<BufferKey> {
        let index = usize::try_from(target.checked_sub(1)?).ok()?;
        self.delivery.targets.get(index).cloned()
    }
}

/// Takes the runtime's updates in order: reactions and their support go
/// to [`subspace_irc_core::reactions::Reactions`], which also follows every event
/// before it is applied; the events are then ingested together.
pub(crate) fn receive(
    hub: &mut Hub,
    updates: Vec<Update>,
    now: DateTime<Utc>,
    cx: &mut Context<Hub>,
) {
    let mut events = Vec::new();
    let mut changed = false;
    for update in updates {
        match update {
            Update::Event(event) => {
                hub.reactions.observe(&event);
                events.push(event);
            }
            other => {
                changed |=
                    subspace_irc_core::reactions::react(&mut hub.reactions, &hub.state, other)
            }
        }
    }
    if !events.is_empty() {
        hub.ingest(events, now, cx);
    } else if hub.state.expire_typing(now) || changed {
        notify_global(hub, cx);
    }
}

/// Current revision stamp for `buffer`.
pub(crate) fn buffer_stamp(hub: &Hub, buffer: &BufferKey) -> (u64, u64, u64) {
    hub.delivery.revisions.stamp(buffer)
}

/// Whether a conversation observing `buffer` must re-sync after a hub
/// notification. Returns `false` only when every notification since `seen`
/// was explicitly scoped to other buffers.
pub(crate) fn buffer_sync_needed(hub: &Hub, buffer: &BufferKey, seen: (u64, u64, u64)) -> bool {
    let current = hub.delivery.revisions.stamp(buffer);
    current.1 != seen.1 || current.2 != seen.2 || current.0 == seen.0
}

fn notify_buffers(hub: &mut Hub, buffers: &[BufferKey], cx: &mut Context<Hub>) {
    hub.delivery.revisions.bump_buffers(buffers);
    cx.notify();
}

fn notify_global(hub: &mut Hub, cx: &mut Context<Hub>) {
    hub.delivery.revisions.bump_global();
    cx.notify();
}

/// If every event in `events` is strictly local to a single buffer, returns
/// the affected buffer keys; otherwise `None` so every conversation syncs.
fn scoped_buffers(events: &[Event]) -> Option<Vec<BufferKey>> {
    let mut buffers = Vec::with_capacity(events.len());
    for event in events {
        let buffer = match event {
            Event::Line(line) | Event::Replayed(line) => &line.buffer,
            Event::History { buffer, .. }
            | Event::Backfill { buffer, .. }
            | Event::Around { buffer, .. }
            | Event::Typing { buffer, .. }
            | Event::ReadMarker { buffer, .. }
            | Event::Joined { buffer }
            | Event::Left { buffer }
            | Event::Topic { buffer, .. }
            | Event::Members { buffer, .. }
            | Event::MemberJoined { buffer, .. } => buffer,
            _ => return None,
        };
        if !buffers.contains(buffer) {
            buffers.push(buffer.clone());
        }
    }
    Some(buffers)
}

/// Bytes of text one message to `buffer` carries without the client
/// splitting it, from our nick and the network's configured username.
pub(crate) fn message_budget(hub: &Hub, buffer: &BufferKey) -> usize {
    let nick = hub
        .state
        .network(&buffer.network)
        .map(|network| network.nick.as_str());
    // Sending needs a connected network, so its nick is known; an unknown
    // one would overstate the budget.
    debug_assert!(nick.is_some(), "message budget for an unknown network");
    let username = hub
        .running
        .iter()
        .find(|network| network.id == buffer.network)
        .map(|network| network.username.as_str())
        .unwrap_or_default();
    let target = match &buffer.target {
        subspace_client_irc::Target::Channel(name) | subspace_client_irc::Target::Query(name) => {
            name.as_str()
        }
        subspace_client_irc::Target::Server => "",
    };
    subspace_client_irc::message_budget(nick.unwrap_or_default(), username, target)
}
