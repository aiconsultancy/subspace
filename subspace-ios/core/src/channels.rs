use std::collections::BTreeMap;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use chrono::{DateTime, Utc};
use subspace_client_irc::reactions::ReactionSummary;
use subspace_client_irc::{
    BufferKey, COMMANDS, Command, ConnectionStatus, Event, LineKind, Member, NetworkConfig,
    NetworkId, Runtime, Sasl, SendResult, Target, Update,
};
use subspace_client_route::{PrivateCa, Route};
use subspace_irc_core::markup::{Mentions, Ref};
use subspace_irc_core::reactions::{Reactions, react};
use subspace_irc_core::state::{Buffer, Entry, HistoryState, IrcState, Network};
use subspace_irc_core::styled::{self, Colour, RunStyle, Styled};

mod sign_in;
#[cfg(test)]
mod sign_in_tests;

pub use sign_in::{IrcCredentialError, IrcCredentialProvider, IrcIssuedLogin};

const PUMP_POLL_INTERVAL: Duration = Duration::from_millis(25);

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum ChannelsError {
    #[error("Embedded network path is not supported yet")]
    UnsupportedNetworkPath,
    #[error("Channels runtime is shut down")]
    RuntimeStopped,
    #[error("Channels runtime could not start")]
    RuntimeUnavailable,
    #[error("Network ID must not be empty")]
    EmptyNetworkId,
    #[error("Network ID appears more than once")]
    DuplicateNetworkId,
    #[error("Host must not be empty")]
    EmptyHost,
    #[error("Nickname must not be empty")]
    EmptyNickname,
    #[error("Channel name must not be empty")]
    EmptyChannel,
    #[error("Channel name contains a character that separates IRC fields")]
    InvalidChannelName,
    #[error("Nickname contains a character that separates IRC fields")]
    InvalidNickname,
    #[error("Channel key is empty or contains a separator")]
    InvalidKey,
    #[error("Username is empty or contains a separator")]
    InvalidUsername,
    #[error("Realname contains a control character")]
    InvalidRealname,
    #[error("Message text contains a carriage return or NUL")]
    InvalidText,
    #[error("Reason contains a character that separates IRC lines")]
    InvalidReason,
    #[error("SASL credentials require TLS")]
    SaslRequiresTls,
    #[error("Invalid CA fingerprint")]
    InvalidCaFingerprint,
    #[error("A CA fingerprint requires TLS")]
    CaFingerprintRequiresTls,
    #[error("Plain-text IRC is only allowed on loopback hosts")]
    PlainTextRequiresLoopback,
    #[error("Network is not configured")]
    NetworkNotConfigured,
    #[error("Network is not connected")]
    NetworkNotConnected,
    #[error("Conversation is not joined")]
    BufferNotJoined,
    #[error("Only /me can be sent from here; send other text without a leading command")]
    UnsupportedCommand,
    #[error("Conversation does not exist")]
    BufferNotFound,
    #[error("Anchor line is no longer held")]
    AnchorNotFound,
    #[error("Conversation is not a channel")]
    BufferNotAChannel,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum IrcSendOutcome {
    Sent,
    Failed { reason: String },
    Uncertain,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum NetworkPath {
    ExistingNetwork,
    Embedded { socks_host: String, socks_port: u16 },
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcNetworkConfig {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub tls: bool,
    pub nickname: String,
    pub alt_nicks: Vec<String>,
    pub username: String,
    pub realname: String,
    /// Sign in with SASL PLAIN, using a login the client's
    /// [`IrcCredentialProvider`] issues for each dial. The server must
    /// accept it before the network registers.
    pub sasl: bool,
    pub channels: Vec<String>,
    pub auto_connect: bool,
    pub highlights: Vec<String>,
    pub ca_fingerprint: Option<String>,
    pub path: NetworkPath,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, uniffi::Enum)]
pub enum IrcTarget {
    Server,
    Channel { name: String },
    Query { nick: String },
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, uniffi::Record)]
pub struct IrcBufferKey {
    pub network_id: String,
    pub target: IrcTarget,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum IrcConnectionStatus {
    Disconnected,
    Connecting,
    Registering,
    Connected {
        nick: String,
    },
    Reconnecting {
        attempt: u32,
        delay_secs: u64,
        error: String,
    },
    /// The server refused the issued sign-in. The network left before
    /// registering, told the provider, and redials with a fresh login
    /// after `delay_secs`.
    SignInRefused {
        attempt: u32,
        delay_secs: u64,
    },
    Failed {
        error: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum IrcHistoryState {
    Idle,
    Loading,
    Complete,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum IrcLineKind {
    Privmsg,
    Notice,
    Action,
    Join,
    Part,
    Quit,
    Kick,
    Nick,
    Topic,
    Mode,
    Invite,
    Info,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum IrcColour {
    Strong,
    Blue,
    Green,
    Red,
    Orange,
    Magenta,
    Yellow,
    Cyan,
    Muted,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Enum)]
pub enum IrcReference {
    Channel {
        name: String,
    },
    Nick {
        nick: String,
    },
    Thread {
        channel: String,
        msgid: String,
    },
    Issue {
        id: String,
    },
    Decision {
        id: String,
    },
    Document {
        identifier: String,
        revision: Option<u32>,
        url: String,
    },
    PullRequest {
        key: String,
        url: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcStyledRun {
    pub text: String,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
    pub monospace: bool,
    pub colour: Option<IrcColour>,
    pub link_url: Option<String>,
    pub reference: Option<IrcReference>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcReactor {
    pub nick: String,
    pub account: Option<String>,
    pub own: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcReactionSummary {
    pub reaction: String,
    pub count: u64,
    pub mine: bool,
    pub stops_agent: bool,
    pub reactors: Vec<IrcReactor>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcTranscriptLine {
    pub seq: i64,
    pub msgid: Option<String>,
    pub reply_to: Option<String>,
    pub timestamp_epoch_secs: i64,
    pub kind: IrcLineKind,
    pub from: Option<String>,
    pub account: Option<String>,
    pub highlight: bool,
    pub own: bool,
    pub unread: bool,
    pub plain_text: String,
    pub runs: Vec<IrcStyledRun>,
    pub reactions: Vec<IrcReactionSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcMember {
    pub nick: String,
    pub prefixes: String,
    pub away: bool,
    pub account: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcBufferState {
    /// An opaque identity that survives display-name changes, such as a
    /// case-only channel echo. Stable for the client's lifetime.
    pub id: u64,
    /// The display network and name. Names are display-only; never use them
    /// to identify a buffer.
    pub key: IrcBufferKey,
    pub topic: Option<String>,
    pub joined: bool,
    pub unread_count: u64,
    pub mention_count: u64,
    /// The newest displayed line identity, or `None` when empty. Folded
    /// lines are skipped, so it matches `lines(Newest).last()`. Treat it as
    /// an identity, not a position.
    pub newest_seq: Option<i64>,
    pub history_state: IrcHistoryState,
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcNetworkState {
    pub id: String,
    pub name: String,
    pub nick: String,
    pub status: IrcConnectionStatus,
    pub reactions_supported: bool,
    pub caps: Vec<String>,
}

/// Network and buffer metadata. Transcript lines are fetched separately with
/// [`ChannelsClient::lines`], so a snapshot never carries buffers' histories.
#[derive(Debug, Clone, Default, PartialEq, Eq, uniffi::Record)]
pub struct ChannelsSnapshot {
    pub networks: Vec<IrcNetworkState>,
    pub buffers: Vec<IrcBufferState>,
}

/// Which lines a [`ChannelsClient::lines`] window returns. `seq` is a line
/// identity, not a position: windows are sliced from the entry the anchor
/// names and come back in display order. An anchor that is no longer held
/// returns [`ChannelsError::AnchorNotFound`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, uniffi::Enum)]
pub enum IrcLineAnchor {
    /// The most recent `limit` lines, in display order.
    Newest,
    /// Up to `limit` lines displayed immediately before `seq`, in display
    /// order.
    Before { seq: i64 },
    /// Up to `limit` lines displayed immediately after `seq`, in display
    /// order.
    After { seq: i64 },
}

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct IrcBufferChange {
    /// The opaque buffer identity from [`IrcBufferState::id`].
    pub buffer_id: u64,
    /// The newest line sequence after the change, or `None` when empty.
    /// Treat it as an identity, not a position.
    pub newest_seq: Option<i64>,
    /// Lines were inserted before the end (history, backfill or around), so
    /// the app must refetch its visible window rather than catch up with
    /// [`IrcLineAnchor::After`].
    pub reset: bool,
    /// Existing lines changed without a new one arriving (reactions, unread
    /// flags, members or a fold), so the visible window must be refetched.
    pub changed_in_place: bool,
}

/// What changed since the previous callback.
#[derive(Debug, Clone, Default, PartialEq, Eq, uniffi::Record)]
pub struct ChannelsChange {
    /// Coalesced detail was dropped, so refetch [`ChannelsClient::snapshot`]
    /// and every visible [`ChannelsClient::lines`] window instead of
    /// applying this change. Coalesced changes after a reload are dropped.
    pub reload: bool,
    /// Network or buffer metadata is stale, including unread and mention
    /// counts: refetch the snapshot.
    pub state_changed: bool,
    /// Buffers with new or restyled lines. Intermediate entries for a buffer
    /// are coalesced: only its newest sequence and the union of its flags
    /// remain.
    pub buffers: Vec<IrcBufferChange>,
}

/// Receives coalesced changes to IRC networks, buffers and transcript lines.
///
/// Every callback runs in order on one delivery thread, never on the caller's
/// thread and never on the main thread; Swift implementations must hop to
/// `@MainActor` before mutating UI state. A slow callback only delays later
/// callbacks: the channel state keeps up, and changes are coalesced so the
/// latest one wins. Never use `DispatchQueue.main.sync` from the callback: the
/// main thread may join the delivery thread on final release. Observers must
/// not strongly retain their `ChannelsClient`.
#[uniffi::export(callback_interface)]
pub trait ChannelsObserver: Send + Sync {
    fn on_change(&self, change: ChannelsChange);
}

/// Most lines one [`ChannelsClient::lines`] call returns.
const MAX_LINE_WINDOW: u32 = 500;
/// Most distinct buffers one pending notification may carry before it is
/// replaced by a reload.
const MAX_PENDING_BUFFERS: usize = 1024;

#[derive(Default)]
struct ChannelsModel {
    irc_state: IrcState,
    /// Kept per network, so a removed network's reactions go with it.
    reactions: BTreeMap<NetworkId, Reactions>,
    configured: bool,
    configs: BTreeMap<NetworkId, NetworkConfig>,
    next_generation: u64,
    buffers: BufferIds,
    /// The last read marker this client sent or the server reported, so a
    /// repeated mark-read does not resend it.
    read_markers: BTreeMap<BufferKey, DateTime<Utc>>,
}

/// Opaque buffer identities, assigned when the core first meets a buffer and
/// kept for the client's lifetime. The shared IRC client canonicalises a
/// channel's spelling, so a case-only echo keeps its key and its id.
#[derive(Default)]
struct BufferIds {
    by_key: BTreeMap<BufferKey, u64>,
    keys: BTreeMap<u64, BufferKey>,
    next: u64,
}

impl BufferIds {
    fn id(&mut self, key: &BufferKey) -> u64 {
        if let Some(id) = self.by_key.get(key) {
            return *id;
        }
        self.next += 1;
        self.by_key.insert(key.clone(), self.next);
        self.keys.insert(self.next, key.clone());
        self.next
    }

    fn key(&self, id: u64) -> Option<BufferKey> {
        self.keys.get(&id).cloned()
    }

    /// Forgets ids of networks that are no longer configured.
    fn retain_networks(&mut self, configs: &BTreeMap<NetworkId, NetworkConfig>) {
        self.by_key
            .retain(|key, _| configs.contains_key(&key.network));
        self.keys
            .retain(|_, key| configs.contains_key(&key.network));
    }
}

/// Changes recorded by reduction but not yet handed to the observer.
struct PendingChanges {
    reload: bool,
    state_changed: bool,
    buffers: BTreeMap<u64, PendingBuffer>,
    limit: usize,
}

#[derive(Clone, Copy, Default)]
struct PendingBuffer {
    newest_seq: Option<i64>,
    reset: bool,
    changed_in_place: bool,
}

impl Default for PendingChanges {
    fn default() -> Self {
        Self {
            reload: false,
            state_changed: false,
            buffers: BTreeMap::new(),
            limit: MAX_PENDING_BUFFERS,
        }
    }
}

impl PendingChanges {
    fn is_empty(&self) -> bool {
        !self.reload && !self.state_changed && self.buffers.is_empty()
    }

    fn state(&mut self) {
        if !self.reload {
            self.state_changed = true;
        }
    }

    fn buffer(
        &mut self,
        buffer_id: u64,
        newest_seq: Option<i64>,
        reset: bool,
        changed_in_place: bool,
    ) {
        if self.reload {
            return;
        }
        if !self.buffers.contains_key(&buffer_id) && self.buffers.len() >= self.limit {
            self.reload();
            return;
        }
        let pending = self.buffers.entry(buffer_id).or_default();
        pending.newest_seq = newest_of(pending.newest_seq, newest_seq);
        pending.reset |= reset;
        pending.changed_in_place |= changed_in_place;
    }

    fn reload(&mut self) {
        self.reload = true;
        self.state_changed = true;
        self.buffers.clear();
    }

    fn take(&mut self) -> Option<ChannelsChange> {
        if self.is_empty() {
            return None;
        }
        let reload = std::mem::take(&mut self.reload);
        let state_changed = std::mem::take(&mut self.state_changed) || reload;
        let buffers = std::mem::take(&mut self.buffers)
            .into_iter()
            .map(|(buffer_id, pending)| IrcBufferChange {
                buffer_id,
                newest_seq: pending.newest_seq,
                reset: pending.reset,
                changed_in_place: pending.changed_in_place,
            })
            .collect();
        Some(ChannelsChange {
            reload,
            state_changed,
            buffers,
        })
    }
}

/// The larger of two optional line identities.
fn newest_of(left: Option<i64>, right: Option<i64>) -> Option<i64> {
    match (left, right) {
        (Some(left), Some(right)) => Some(left.max(right)),
        (Some(left), None) => Some(left),
        (None, right) => right,
    }
}

/// The observer and its undelivered changes, kept under one lock so a new
/// observer and the reload it must receive change together.
#[derive(Default)]
struct DeliveryState {
    observer: Option<Arc<dyn ChannelsObserver>>,
    pending: PendingChanges,
}

#[cfg(test)]
type SendHook = Arc<dyn Fn(&ClientInner) + Send + Sync>;

struct ClientInner {
    runtime: Mutex<Option<Runtime>>,
    model: Mutex<ChannelsModel>,
    pending_sends: Mutex<BTreeMap<u64, PendingSend>>,
    next_send: AtomicU64,
    credentials: sign_in::ProviderSlot,
    delivery: Mutex<DeliveryState>,
    stop: AtomicBool,
    wake: (Mutex<bool>, Condvar),
    delivery_wake: (Mutex<bool>, Condvar),
    pump: Mutex<Option<JoinHandle<()>>>,
    delivery_thread: Mutex<Option<JoinHandle<()>>>,
    /// A test-only probe run after a command reaches the runtime, while the
    /// caller decides what to do next.
    #[cfg(test)]
    send_hook: Mutex<Option<SendHook>>,
    /// Faults a Tear host plants; only a `tear-faults` build has them.
    #[cfg(feature = "tear-faults")]
    faults: Mutex<Faults>,
}

/// Faults a `tear-faults` build keeps for a Tear host. Nothing reads them
/// unless a host plants one.
#[cfg(feature = "tear-faults")]
#[derive(Default)]
struct Faults {
    planted: Vec<String>,
    held_text: Option<String>,
    held: u64,
}

struct PendingSend {
    network: NetworkId,
    generation: u64,
    sender: tokio::sync::oneshot::Sender<IrcSendOutcome>,
}

/// Owns the tokio-backed IRC runtime and Channels state for the iOS app.
#[derive(uniffi::Object)]
pub struct ChannelsClient {
    inner: Arc<ClientInner>,
}

impl Drop for ChannelsClient {
    fn drop(&mut self) {
        shutdown_inner(&self.inner);
    }
}

#[uniffi::export]
impl ChannelsClient {
    #[uniffi::constructor]
    pub fn new() -> Result<Arc<Self>, ChannelsError> {
        Self::with_threads(
            |inner| {
                std::thread::Builder::new()
                    .name("subspace-mobile-channels".to_owned())
                    .spawn(move || run_pump(&inner))
            },
            |inner| {
                std::thread::Builder::new()
                    .name("subspace-mobile-channels-delivery".to_owned())
                    .spawn(move || run_delivery(&inner))
            },
        )
    }

    /// Registers or clears the observer. A new observer is notified on the
    /// delivery thread with a reload, so it fetches the current snapshot and
    /// visible line windows. Callbacks never run on the caller's thread.
    /// The observer and its backlog change under one lock; the old observer
    /// is dropped after it is released.
    pub fn set_observer(&self, observer: Option<Box<dyn ChannelsObserver>>) {
        let observer: Option<Arc<dyn ChannelsObserver>> = observer.map(Arc::from);
        let replaced = {
            let Ok(mut state) = self.inner.delivery.lock() else {
                return;
            };
            if self.inner.stop.load(Ordering::SeqCst) {
                observer
            } else {
                let replaced = std::mem::replace(&mut state.observer, observer);
                if state.observer.is_some() {
                    state.pending.reload();
                } else {
                    // No observer: nothing can be delivered, so drop the backlog.
                    state.pending = PendingChanges {
                        limit: state.pending.limit,
                        ..PendingChanges::default()
                    };
                }
                replaced
            }
        };
        drop(replaced);
        wake_delivery(&self.inner);
    }

    /// Sets or clears the provider of SASL logins for networks configured
    /// with `sasl`. A network that dials without one retries later. The
    /// provider is released on shutdown.
    pub fn set_credential_provider(&self, provider: Option<Box<dyn IrcCredentialProvider>>) {
        let provider: Option<Arc<dyn IrcCredentialProvider>> = provider.map(Arc::from);
        let replaced = {
            let Ok(mut slot) = self.inner.credentials.lock() else {
                return;
            };
            if self.inner.stop.load(Ordering::SeqCst) {
                provider
            } else {
                std::mem::replace(&mut *slot, provider)
            }
        };
        drop(replaced);
    }

    pub fn configure_networks(
        &self,
        configs: Vec<IrcNetworkConfig>,
        highlights: Vec<String>,
    ) -> Result<(), ChannelsError> {
        self.ensure_running()?;
        let mut converted: Vec<NetworkConfig> = configs
            .into_iter()
            .map(|config| convert_network_config(config, &self.inner.credentials))
            .collect::<Result<Vec<_>, _>>()?;
        let mut ids = std::collections::BTreeSet::new();
        if !converted.iter().all(|config| ids.insert(config.id.clone())) {
            return Err(ChannelsError::DuplicateNetworkId);
        }
        {
            let Ok(mut model) = self.inner.model.lock() else {
                return Err(ChannelsError::RuntimeStopped);
            };
            let mut next_generation = model.next_generation;
            for config in &mut converted {
                if let Some(previous) = model.configs.get(&config.id) {
                    config.generation = previous.generation;
                    if *config == *previous {
                        continue;
                    }
                }
                next_generation = next_generation
                    .checked_add(1)
                    .ok_or(ChannelsError::RuntimeStopped)?;
                config.generation = next_generation;
            }
            // The model changes only once the runtime has taken the networks.
            self.send_command(Command::Configure(converted.clone()))?;
            model.next_generation = next_generation;
            model.configs = converted
                .iter()
                .map(|config| (config.id.clone(), config.clone()))
                .collect();
            self.retire_stale_sends(&model.configs);
            let ChannelsModel {
                reactions,
                configs,
                read_markers,
                buffers: ids,
                ..
            } = &mut *model;
            reactions.retain(|network, _| configs.contains_key(network));
            read_markers.retain(|key, _| configs.contains_key(&key.network));
            ids.retain_networks(configs);
            if model.configured {
                model.irc_state.reconfigure(&converted, highlights);
            } else {
                model.irc_state = IrcState::new(&converted, highlights);
                model.configured = true;
            }
        }
        record_reload(&self.inner);
        Ok(())
    }

    pub fn connect_network(&self, network_id: String) -> Result<(), ChannelsError> {
        if network_id.trim().is_empty() {
            return Err(ChannelsError::EmptyNetworkId);
        }
        self.send_command(Command::Connect(NetworkId(network_id)))
    }

    pub fn disconnect_network(
        &self,
        network_id: String,
        reason: String,
    ) -> Result<(), ChannelsError> {
        if network_id.trim().is_empty() {
            return Err(ChannelsError::EmptyNetworkId);
        }
        if !valid_reason(&reason) {
            return Err(ChannelsError::InvalidReason);
        }
        self.send_command(Command::Disconnect {
            network: NetworkId(network_id),
            reason,
        })
    }

    pub fn join_channel(
        &self,
        network_id: String,
        channel: String,
        key: Option<String>,
    ) -> Result<(), ChannelsError> {
        if network_id.trim().is_empty() {
            return Err(ChannelsError::EmptyNetworkId);
        }
        if channel.trim().is_empty() {
            return Err(ChannelsError::EmptyChannel);
        }
        if !valid_name(&channel) {
            return Err(ChannelsError::InvalidChannelName);
        }
        if let Some(key) = &key
            && !valid_key(key)
        {
            return Err(ChannelsError::InvalidKey);
        }
        self.send_command(Command::Join {
            network: NetworkId(network_id),
            channel,
            key,
        })
    }

    /// Leaves the channel behind `buffer`. The buffer id comes from
    /// [`IrcBufferState::id`].
    pub fn part_channel(&self, buffer: u64, reason: String) -> Result<(), ChannelsError> {
        let key = self.buffer_key(buffer)?;
        if !matches!(key.target, Target::Channel(_)) {
            return Err(ChannelsError::BufferNotAChannel);
        }
        if !valid_reason(&reason) {
            return Err(ChannelsError::InvalidReason);
        }
        self.send_command(Command::Part {
            buffer: key,
            reason,
        })
    }

    pub fn open_query(&self, network_id: String, nick: String) -> Result<(), ChannelsError> {
        if network_id.trim().is_empty() {
            return Err(ChannelsError::EmptyNetworkId);
        }
        if nick.trim().is_empty() {
            return Err(ChannelsError::EmptyNickname);
        }
        if channel_shaped(&nick) || !valid_name(&nick) {
            return Err(ChannelsError::InvalidNickname);
        }
        self.send_command(Command::Query {
            network: NetworkId(network_id),
            nick,
        })
    }

    pub async fn send_message(
        &self,
        buffer: u64,
        text: String,
        reply_to: Option<String>,
    ) -> Result<IrcSendOutcome, ChannelsError> {
        if self.inner.stop.load(Ordering::SeqCst) {
            return Err(ChannelsError::RuntimeStopped);
        }
        if text.contains('\0') || has_bare_cr(&text) {
            return Err(ChannelsError::InvalidText);
        }
        let key = self.buffer_key(buffer)?;
        let (text, action) = outgoing_text(text)?;
        let (sender, receiver) = tokio::sync::oneshot::channel();
        let id = self
            .inner
            .next_send
            .try_update(Ordering::SeqCst, Ordering::SeqCst, |id| id.checked_add(1))
            .map_err(|_| ChannelsError::RuntimeStopped)?;
        {
            let Ok(model) = self.inner.model.lock() else {
                return Err(ChannelsError::RuntimeStopped);
            };
            let Some(network) = model.irc_state.network(&key.network) else {
                return Err(ChannelsError::NetworkNotConfigured);
            };
            if !matches!(network.status, ConnectionStatus::Connected { .. }) {
                return Err(ChannelsError::NetworkNotConnected);
            }
            // Only a private conversation may be written to without a join.
            if !model
                .irc_state
                .buffer(&key)
                .is_some_and(|buffer| match key.target {
                    Target::Channel(_) => buffer.joined,
                    Target::Query(_) => true,
                    Target::Server => false,
                })
            {
                return Err(ChannelsError::BufferNotJoined);
            }
            let Ok(mut pending) = self.inner.pending_sends.lock() else {
                return Err(ChannelsError::RuntimeStopped);
            };
            let Some(config) = model.configs.get(&key.network) else {
                return Err(ChannelsError::NetworkNotConfigured);
            };
            pending.insert(
                id,
                PendingSend {
                    network: key.network.clone(),
                    generation: config.generation,
                    sender,
                },
            );
            let command = Command::SendText {
                buffer: key,
                id,
                text,
                action,
                reply_to,
            };
            if let Err(error) = self.dispatch_send(command) {
                pending.remove(&id);
                return Err(error);
            }
        };
        Ok(receiver.await.unwrap_or(IrcSendOutcome::Uncertain))
    }

    pub fn react(&self, buffer: u64, msgid: String, reaction: String) -> Result<(), ChannelsError> {
        let buffer = self.buffer_key(buffer)?;
        self.send_command(Command::React {
            buffer,
            msgid,
            reaction,
        })
    }

    pub fn unreact(
        &self,
        buffer: u64,
        msgid: String,
        reaction: String,
    ) -> Result<(), ChannelsError> {
        let buffer = self.buffer_key(buffer)?;
        self.send_command(Command::Unreact {
            buffer,
            msgid,
            reaction,
        })
    }

    pub fn mark_read(&self, buffer: u64) -> Result<(), ChannelsError> {
        self.mark_read_through(buffer, None)
    }

    /// Marks `buffer` read only if it has not advanced past `max_seq`, so a
    /// queued read receipt never marks messages the user has not seen yet.
    pub fn mark_read_through(
        &self,
        buffer: u64,
        max_seq: Option<i64>,
    ) -> Result<(), ChannelsError> {
        let Ok(mut model) = self.inner.model.lock() else {
            return Err(ChannelsError::RuntimeStopped);
        };
        self.ensure_running()?;
        let Some(key) = model.buffers.key(buffer) else {
            return Err(ChannelsError::BufferNotFound);
        };
        let Some(held) = model.irc_state.buffer(&key) else {
            return Err(ChannelsError::BufferNotFound);
        };
        let newest = newest_seq(held);
        if let Some(visible) = max_seq
            && has_unread_after(held, visible)
        {
            return Ok(());
        }
        let Some(time) = held.entries.back().map(|entry| entry.line.time) else {
            return Ok(());
        };
        let known = model.read_markers.get(&key).copied();
        let needed =
            held.unread > 0 || held.highlights > 0 || known.is_none_or(|marker| marker < time);
        if !needed {
            return Ok(());
        }
        // Model then runtime, as `configure_networks` does. Holding the
        // model keeps a newer line from being marked by the older time sent.
        self.send_command(Command::MarkRead {
            buffer: key.clone(),
            time,
        })?;
        model.irc_state.mark_read(&key);
        let marker = model.read_markers.entry(key).or_insert(time);
        *marker = (*marker).max(time);
        drop(model);
        record_buffer(&self.inner, buffer, newest, false, true);
        record_state(&self.inner);
        Ok(())
    }

    pub fn load_history(&self, buffer: u64, limit: u16) -> Result<(), ChannelsError> {
        let key = self.buffer_key(buffer)?;
        let Ok(mut model) = self.inner.model.lock() else {
            return Err(ChannelsError::RuntimeStopped);
        };
        self.ensure_running()?;
        let Some(held) = model.irc_state.buffer(&key) else {
            return Err(ChannelsError::BufferNotFound);
        };
        if held.history.state != HistoryState::Idle {
            return Ok(());
        }
        let before = held.entries.front().map(|entry| entry.line.time);
        // Model then runtime. Holding the model until `Loading` is recorded
        // stops the runtime's immediate answer from being applied first.
        self.send_command(Command::LoadHistory {
            buffer: key.clone(),
            before,
            limit,
        })?;
        model.irc_state.older_history(&key, limit);
        drop(model);
        record_state(&self.inner);
        Ok(())
    }

    /// A window of styled transcript lines for `buffer`, in display order.
    /// `limit` is clamped to 500. `Newest` returns the latest lines,
    /// `Before` pages older lines and `After` pages newer ones. The anchor
    /// is a line identity; an anchor no longer held, including one folded
    /// out of the window, returns `AnchorNotFound`.
    pub fn lines(
        &self,
        buffer: u64,
        anchor: IrcLineAnchor,
        limit: u32,
    ) -> Result<Vec<IrcTranscriptLine>, ChannelsError> {
        let key = self.buffer_key(buffer)?;
        let limit = limit.min(MAX_LINE_WINDOW) as usize;
        #[cfg(feature = "tear-faults")]
        let anchor = if self.fault_planted("window-ignores-anchor") {
            IrcLineAnchor::Newest
        } else {
            anchor
        };
        let Ok(model) = self.inner.model.lock() else {
            return Err(ChannelsError::RuntimeStopped);
        };
        let Some(buffer) = model.irc_state.buffer(&key) else {
            return Err(ChannelsError::BufferNotFound);
        };
        if limit == 0 {
            return Ok(Vec::new());
        }
        convert_window(
            &model.irc_state,
            &model.reactions,
            &key,
            buffer,
            anchor,
            limit,
        )
    }

    /// Members currently in `buffer`, fetched on demand rather than carried
    /// in every [`ChannelsSnapshot`].
    pub fn members(&self, buffer: u64) -> Result<Vec<IrcMember>, ChannelsError> {
        let Ok(model) = self.inner.model.lock() else {
            return Err(ChannelsError::RuntimeStopped);
        };
        let Some(key) = model.buffers.key(buffer) else {
            return Err(ChannelsError::BufferNotFound);
        };
        let Some(held) = model.irc_state.buffer(&key) else {
            return Err(ChannelsError::BufferNotFound);
        };
        Ok(held.members.iter().map(convert_member).collect())
    }

    pub fn snapshot(&self) -> ChannelsSnapshot {
        let Ok(mut model) = self.inner.model.lock() else {
            return ChannelsSnapshot::default();
        };
        build_snapshot(&mut model)
    }

    pub fn shutdown(&self) {
        shutdown_inner(&self.inner);
    }
}

impl ChannelsClient {
    /// Starts the runtime and both threads. Without either thread nothing is
    /// delivered, so a failed spawn stops what had started and throws.
    fn with_threads(
        spawn_pump: impl FnOnce(Arc<ClientInner>) -> std::io::Result<JoinHandle<()>>,
        spawn_delivery: impl FnOnce(Arc<ClientInner>) -> std::io::Result<JoinHandle<()>>,
    ) -> Result<Arc<Self>, ChannelsError> {
        let runtime = Runtime::start();
        let client = Self {
            inner: Arc::new(ClientInner {
                runtime: Mutex::new(Some(runtime)),
                model: Mutex::new(ChannelsModel::default()),
                pending_sends: Mutex::new(BTreeMap::new()),
                next_send: AtomicU64::new(0),
                credentials: sign_in::ProviderSlot::default(),
                delivery: Mutex::new(DeliveryState::default()),
                stop: AtomicBool::new(false),
                wake: (Mutex::new(false), Condvar::new()),
                delivery_wake: (Mutex::new(false), Condvar::new()),
                pump: Mutex::new(None),
                delivery_thread: Mutex::new(None),
                #[cfg(test)]
                send_hook: Mutex::new(None),
                #[cfg(feature = "tear-faults")]
                faults: Mutex::new(Faults::default()),
            }),
        };
        let pump = match spawn_pump(Arc::clone(&client.inner)) {
            Ok(pump) => pump,
            Err(_) => {
                shutdown_inner(&client.inner);
                return Err(ChannelsError::RuntimeUnavailable);
            }
        };
        let delivery = match spawn_delivery(Arc::clone(&client.inner)) {
            Ok(delivery) => delivery,
            Err(_) => {
                // Stop and join the pump this call started rather than
                // detaching it when its partner cannot run.
                client.inner.stop.store(true, Ordering::SeqCst);
                wake_pump(&client.inner);
                let _ = pump.join();
                shutdown_inner(&client.inner);
                return Err(ChannelsError::RuntimeUnavailable);
            }
        };
        if let Ok(mut slot) = client.inner.pump.lock() {
            *slot = Some(pump);
        }
        if let Ok(mut slot) = client.inner.delivery_thread.lock() {
            *slot = Some(delivery);
        }
        Ok(Arc::new(client))
    }

    /// Sends a message command to the runtime, unless a `tear-faults` host holds it.
    fn dispatch_send(&self, command: Command) -> Result<(), ChannelsError> {
        #[cfg(feature = "tear-faults")]
        {
            if self.holds_send(&command) {
                return Ok(());
            }
        }
        self.send_command(command)
    }

    /// Retires the sends a configuration no longer covers. A `tear-faults` host
    /// can plant `drop-pending-on-reconfigure`, which leaves them pending.
    fn retire_stale_sends(&self, configs: &BTreeMap<NetworkId, NetworkConfig>) {
        #[cfg(feature = "tear-faults")]
        {
            if self.fault_planted("drop-pending-on-reconfigure") {
                return;
            }
        }
        retire_pending_sends(&self.inner, configs);
    }

    /// Checked before a change to the model that a command must follow, so
    /// a stopped runtime leaves the model as it was.
    fn ensure_running(&self) -> Result<(), ChannelsError> {
        let running = !self.inner.stop.load(Ordering::SeqCst)
            && self
                .inner
                .runtime
                .lock()
                .is_ok_and(|runtime| runtime.is_some());
        running.then_some(()).ok_or(ChannelsError::RuntimeStopped)
    }

    /// Resolves an opaque buffer id to the core's buffer key.
    fn buffer_key(&self, buffer: u64) -> Result<BufferKey, ChannelsError> {
        let Ok(model) = self.inner.model.lock() else {
            return Err(ChannelsError::RuntimeStopped);
        };
        model
            .buffers
            .key(buffer)
            .ok_or(ChannelsError::BufferNotFound)
    }

    fn send_command(&self, command: Command) -> Result<(), ChannelsError> {
        if self.inner.stop.load(Ordering::SeqCst) {
            return Err(ChannelsError::RuntimeStopped);
        }
        let sent = {
            let Ok(guard) = self.inner.runtime.lock() else {
                return Err(ChannelsError::RuntimeStopped);
            };
            let Some(runtime) = guard.as_ref() else {
                return Err(ChannelsError::RuntimeStopped);
            };
            runtime.try_send(command)
        };
        if !sent {
            return Err(ChannelsError::RuntimeStopped);
        }
        #[cfg(test)]
        {
            let hook = self
                .inner
                .send_hook
                .lock()
                .ok()
                .and_then(|hook| hook.clone());
            if let Some(hook) = hook {
                hook(&self.inner);
            }
        }
        wake_pump(&self.inner);
        Ok(())
    }
}

/// Composer text as IRC text, and whether it is an action. A leading slash
/// is literal unless it names a known command: `/me` sends an action and the
/// others are refused, since the app does not run IRC commands.
fn outgoing_text(text: String) -> Result<(String, bool), ChannelsError> {
    let Some(rest) = text.strip_prefix('/') else {
        return Ok((text, false));
    };
    let (name, args) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    let name = name.to_ascii_lowercase();
    if name == "me" {
        return Ok((args.to_owned(), true));
    }
    if COMMANDS.iter().any(|command| command.answers(&name)) {
        return Err(ChannelsError::UnsupportedCommand);
    }
    Ok((text, false))
}

fn shutdown_inner(inner: &ClientInner) {
    inner.stop.store(true, Ordering::SeqCst);
    wake_pump(inner);
    wake_delivery(inner);
    let current_thread = std::thread::current().id();
    join_thread(&inner.pump, current_thread);
    join_thread(&inner.delivery_thread, current_thread);
    if let Ok(mut runtime) = inner.runtime.lock() {
        *runtime = None;
    }
    if let Ok(mut pending) = inner.pending_sends.lock() {
        for (_, send) in std::mem::take(&mut *pending) {
            let _ = send.sender.send(IrcSendOutcome::Uncertain);
        }
    }
    let observer = inner
        .delivery
        .lock()
        .ok()
        .and_then(|mut state| state.observer.take());
    drop(observer);
    let provider = inner
        .credentials
        .lock()
        .ok()
        .and_then(|mut provider| provider.take());
    drop(provider);
}

fn join_thread(slot: &Mutex<Option<JoinHandle<()>>>, current: std::thread::ThreadId) {
    let handle = slot.lock().ok().and_then(|mut slot| slot.take());
    if let Some(handle) = handle
        && handle.thread().id() != current
    {
        let _ = handle.join();
    }
}

fn wake_pump(inner: &ClientInner) {
    let (lock, condvar) = &inner.wake;
    if let Ok(mut pending) = lock.lock() {
        *pending = true;
        condvar.notify_all();
    }
}

fn wake_delivery(inner: &ClientInner) {
    let (lock, condvar) = &inner.delivery_wake;
    if let Ok(mut wake) = lock.lock() {
        *wake = true;
        condvar.notify_all();
    }
}

fn record_reload(inner: &ClientInner) {
    if let Ok(mut state) = inner.delivery.lock() {
        state.pending.reload();
    }
    wake_delivery(inner);
}

fn record_state(inner: &ClientInner) {
    if let Ok(mut state) = inner.delivery.lock() {
        state.pending.state();
    }
    wake_delivery(inner);
}

fn record_buffer(
    inner: &ClientInner,
    buffer_id: u64,
    newest_seq: Option<i64>,
    reset: bool,
    changed_in_place: bool,
) {
    if let Ok(mut state) = inner.delivery.lock() {
        state
            .pending
            .buffer(buffer_id, newest_seq, reset, changed_in_place);
    }
    wake_delivery(inner);
}

fn run_pump(inner: &ClientInner) {
    let (lock, condvar) = &inner.wake;
    while !inner.stop.load(Ordering::SeqCst) {
        drain_once(inner);
        if inner.stop.load(Ordering::SeqCst) {
            break;
        }
        let Ok(mut guard) = lock.lock() else {
            break;
        };
        if !*guard && !inner.stop.load(Ordering::SeqCst) {
            let (next, _) = match condvar.wait_timeout(guard, PUMP_POLL_INTERVAL) {
                Ok(result) => result,
                Err(poisoned) => poisoned.into_inner(),
            };
            guard = next;
        }
        *guard = false;
    }
    drain_once(inner);
}

/// Hands coalesced changes to the observer, one at a time and in order. Kept
/// apart from reduction so a slow observer only delays its own callbacks.
fn run_delivery(inner: &ClientInner) {
    let (lock, condvar) = &inner.delivery_wake;
    loop {
        // Shutdown wins over a change recorded but not yet delivered: no
        // observer sees state change after the client stops.
        if inner.stop.load(Ordering::SeqCst) {
            break;
        }
        // The observer and the change it receives are taken together, so a
        // new observer cannot miss or duplicate what the old one had. With
        // no change waiting, fall through to the wake below rather than
        // spinning on an idle observer.
        let delivery = inner.delivery.lock().ok().and_then(|mut state| {
            state
                .observer
                .clone()
                .and_then(|observer| state.pending.take().map(|change| (observer, change)))
        });
        if let Some((observer, change)) = delivery {
            observer.on_change(change);
            continue;
        }
        let Ok(mut wake) = lock.lock() else {
            break;
        };
        while !*wake && !inner.stop.load(Ordering::SeqCst) {
            let next = match condvar.wait(wake) {
                Ok(next) => next,
                Err(poisoned) => poisoned.into_inner(),
            };
            wake = next;
        }
        *wake = false;
    }
}

fn drain_once(inner: &ClientInner) {
    let updates = {
        let Ok(guard) = inner.runtime.lock() else {
            return;
        };
        let Some(runtime) = guard.as_ref() else {
            return;
        };
        runtime.drain_updates_with_generation()
    };
    process_updates(inner, updates);
}

/// What an update means for the pending sends.
enum Answer {
    Sent(u64, SendResult),
    Lost(NetworkId, Option<u64>),
}

fn process_updates(inner: &ClientInner, updates: Vec<(Option<u64>, Update)>) {
    let answers: Vec<Answer> = updates
        .iter()
        .filter_map(|(generation, update)| match update {
            Update::Event(Event::Sent { id, result, .. }) => {
                Some(Answer::Sent(*id, result.clone()))
            }
            Update::Event(Event::Status {
                network,
                status:
                    ConnectionStatus::Disconnected
                    | ConnectionStatus::Reconnecting { .. }
                    | ConnectionStatus::Failed { .. },
            }) => Some(Answer::Lost(network.clone(), *generation)),
            _ => None,
        })
        .collect();
    let (changed, buffers) = {
        let Ok(mut model) = inner.model.lock() else {
            return;
        };
        let now = Utc::now();
        let changed = apply_updates(&mut model, updates, now);
        // As Desktop's update loop: expire typing on every pass, and drop
        // the request endings it would keep for a store this app lacks.
        // Typing is not in the snapshot, so neither it nor its expiry is a
        // state change.
        model.irc_state.expire_typing(now);
        model.irc_state.take_endings();
        let buffers = {
            let ChannelsModel {
                irc_state,
                buffers: ids,
                ..
            } = &mut *model;
            changed
                .buffers
                .iter()
                .filter_map(|(key, changed)| {
                    // A buffer that has already gone needs neither an id nor
                    // a notification.
                    let held = irc_state.buffer(key)?;
                    Some((
                        ids.id(key),
                        newest_seq(held),
                        changed.reset,
                        changed.changed_in_place,
                    ))
                })
                .collect::<Vec<_>>()
        };
        (changed.changed, buffers)
    };
    for answer in answers {
        match answer {
            Answer::Sent(id, result) => complete_send(inner, id, &result),
            Answer::Lost(network, generation) => fail_pending_network(inner, &network, generation),
        }
    }
    if changed {
        record_state(inner);
    }
    for (key, newest_seq, reset, changed_in_place) in buffers {
        record_buffer(inner, key, newest_seq, reset, changed_in_place);
    }
}

fn complete_send(inner: &ClientInner, id: u64, result: &SendResult) {
    let Ok(mut pending) = inner.pending_sends.lock() else {
        return;
    };
    let Some(send) = pending.remove(&id) else {
        return;
    };
    let outcome = match result {
        SendResult::Written => IrcSendOutcome::Sent,
        SendResult::Refused(reason) => IrcSendOutcome::Failed {
            reason: reason.clone(),
        },
        SendResult::Uncertain(_) => IrcSendOutcome::Uncertain,
    };
    let _ = send.sender.send(outcome);
}

fn fail_pending_network(inner: &ClientInner, network: &NetworkId, generation: Option<u64>) {
    let Ok(mut pending) = inner.pending_sends.lock() else {
        return;
    };
    let ids: Vec<u64> = pending
        .iter()
        .filter(|(_, send)| &send.network == network && Some(send.generation) == generation)
        .map(|(id, _)| *id)
        .collect();
    for id in ids {
        if let Some(send) = pending.remove(&id) {
            let _ = send.sender.send(IrcSendOutcome::Uncertain);
        }
    }
}

fn retire_pending_sends(inner: &ClientInner, configs: &BTreeMap<NetworkId, NetworkConfig>) {
    let Ok(mut pending) = inner.pending_sends.lock() else {
        return;
    };
    let ids: Vec<u64> = pending
        .iter()
        .filter(|(_, send)| {
            !configs
                .get(&send.network)
                .is_some_and(|config| config.generation == send.generation)
        })
        .map(|(id, _)| *id)
        .collect();
    for id in ids {
        if let Some(send) = pending.remove(&id) {
            let _ = send.sender.send(IrcSendOutcome::Uncertain);
        }
    }
}

/// What one batch of updates changed.
#[derive(Default)]
struct Changed {
    changed: bool,
    /// Changed buffers by key, with whether lines were inserted before the
    /// end and whether held lines changed. Unique keys also keep a batch
    /// from scanning a buffer twice.
    buffers: BTreeMap<BufferKey, ChangedBuffer>,
}

#[derive(Clone, Copy, Default)]
struct ChangedBuffer {
    reset: bool,
    changed_in_place: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FoldedFingerprint {
    len: usize,
    sum: u64,
    xor: u64,
}

fn folded_fingerprint(folded: &std::collections::HashSet<i64>) -> FoldedFingerprint {
    let mut sum: u64 = 0;
    let mut xor: u64 = 0;
    for &seq in folded {
        let mixed = mix_u64(seq as u64);
        sum = sum.wrapping_add(mixed);
        xor ^= mixed;
    }
    FoldedFingerprint {
        len: folded.len(),
        sum,
        xor,
    }
}

fn mix_u64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

/// Whether `update` only mutates buffer-scoped state (reactions, member roster
/// or read markers) rather than snapshot-level metadata, given whether the
/// buffer already existed and its unread counts before and after reduction.
enum SnapshotImpact {
    Always,
    OnlyIfBufferCreated,
    OnlyIfCountsOrBufferChanged,
}

fn apply_updates(
    model: &mut ChannelsModel,
    updates: Vec<(Option<u64>, Update)>,
    now: DateTime<Utc>,
) -> Changed {
    let mut changed = Changed::default();
    for (generation, update) in updates {
        // Send answers are resolved by `complete_send`, not retained in IrcState.
        if matches!(update, Update::Event(Event::Sent { .. })) {
            continue;
        }
        let network = match &update {
            Update::Event(event) => event_network(event),
            Update::Reaction(reaction) => &reaction.buffer.network,
            Update::ReactionRefused { buffer, .. } => &buffer.network,
            Update::ReactionSupport { network, .. } => network,
            // Unknown updates must not resurrect state for a retired network.
            _ => continue,
        }
        .clone();
        if !model
            .configs
            .get(&network)
            .is_some_and(|config| Some(config.generation) == generation)
        {
            continue;
        }
        let buffer = update_buffer(&update).cloned();
        let existing_buffer = buffer.as_ref().and_then(|key| model.irc_state.buffer(key));
        let buffer_existed = existing_buffer.is_some();
        let counts_before = existing_buffer.map(|held| (held.unread, held.highlights));
        // Typing lives in the model but not in the snapshot or line windows,
        // so its changes are not reported. A notice that opens a buffer is
        // reported, because the buffer list itself changed.
        let typing = matches!(&update, Update::Event(Event::Typing { .. }));
        let typing_created = typing && !buffer_existed;
        // History, backfill and a replay insert lines before the end, so an
        // existing window can no longer catch up with `After`.
        let reset = matches!(
            &update,
            Update::Event(Event::History { .. } | Event::Backfill { .. } | Event::Around { .. })
        );
        // A failed connection and our own nick change touch every buffer of
        // the network, so the app must refresh them too.
        let (touched_network, own_nick) = match &update {
            Update::Event(Event::Status {
                network,
                status:
                    ConnectionStatus::Disconnected
                    | ConnectionStatus::Reconnecting { .. }
                    | ConnectionStatus::Failed { .. },
            }) => (Some(network.clone()), false),
            Update::Event(Event::OwnNick { network, .. }) => (Some(network.clone()), true),
            _ => (None, false),
        };
        // Reactions, read markers, member lists and our own nick change held
        // lines without adding one.
        let mut changed_in_place = matches!(
            &update,
            Update::Reaction(_)
                | Update::ReactionRefused { .. }
                | Update::Event(
                    Event::ReadMarker { .. }
                        | Event::Members { .. }
                        | Event::MemberJoined { .. }
                        | Event::MemberLeft { .. }
                        | Event::MemberChanged { .. }
                        | Event::OwnNick { .. }
                )
        );
        let snapshot_impact = match &update {
            Update::Reaction(_)
            | Update::ReactionRefused { .. }
            | Update::Event(
                Event::Members { .. }
                | Event::MemberJoined { .. }
                | Event::MemberLeft { .. }
                | Event::MemberChanged { .. },
            ) => SnapshotImpact::OnlyIfBufferCreated,
            Update::Event(Event::ReadMarker { .. }) => SnapshotImpact::OnlyIfCountsOrBufferChanged,
            _ => SnapshotImpact::Always,
        };
        // Only fingerprint the folded set when `changed_in_place` and `reset`
        // are not already set, avoiding any allocation or scan on every event.
        let folded_before = if !changed_in_place && !reset {
            existing_buffer.map(|held| folded_fingerprint(&held.folded))
        } else {
            None
        };
        let reactions = model.reactions.entry(network).or_default();
        let applied = match update {
            Update::Event(event) => {
                if let Event::ReadMarker { buffer, time } = &event {
                    let marker = model.read_markers.entry(buffer.clone()).or_insert(*time);
                    *marker = (*marker).max(*time);
                }
                reactions.observe(&event);
                model.irc_state.apply(event, now);
                true
            }
            other => react(reactions, &model.irc_state, other),
        };
        if !applied {
            continue;
        }
        if typing && !typing_created {
            continue;
        }
        let snapshot_changed = match snapshot_impact {
            SnapshotImpact::Always => true,
            SnapshotImpact::OnlyIfBufferCreated => !buffer_existed,
            SnapshotImpact::OnlyIfCountsOrBufferChanged => {
                !buffer_existed
                    || buffer
                        .as_ref()
                        .and_then(|key| model.irc_state.buffer(key))
                        .map(|held| (held.unread, held.highlights))
                        != counts_before
            }
        };
        if snapshot_changed {
            changed.changed = true;
        }
        if let Some(before) = folded_before
            && let Some(key) = &buffer
            && let Some(held) = model.irc_state.buffer(key)
            && folded_fingerprint(&held.folded) != before
        {
            // A line folded, unfolded or replaced a fold in the window.
            changed_in_place = true;
        }
        if let Some(buffer) = buffer {
            let entry = changed.buffers.entry(buffer).or_default();
            entry.reset |= reset;
            entry.changed_in_place |= changed_in_place;
        }
        if let Some(network) = touched_network {
            let buffers: Vec<BufferKey> = model
                .irc_state
                .buffers()
                .filter(|(key, _)| key.network == network)
                .map(|(key, _)| key.clone())
                .collect();
            for buffer in buffers {
                let entry = changed.buffers.entry(buffer).or_default();
                entry.reset |= reset;
                entry.changed_in_place |= own_nick;
            }
        }
    }
    changed
}

fn update_buffer(update: &Update) -> Option<&BufferKey> {
    match update {
        Update::Event(event) => event_buffer(event),
        Update::Reaction(reaction) => Some(&reaction.buffer),
        Update::ReactionRefused { buffer, .. } => Some(buffer),
        _ => None,
    }
}

fn event_buffer(event: &Event) -> Option<&BufferKey> {
    match event {
        Event::Status { .. }
        | Event::Capabilities { .. }
        | Event::OwnNick { .. }
        | Event::NickStatus { .. }
        | Event::ChannelList { .. } => None,
        Event::Line(line) | Event::Replayed(line) => Some(&line.buffer),
        Event::AutojoinRetired(buffer)
        | Event::History { buffer, .. }
        | Event::Backfill { buffer, .. }
        | Event::Around { buffer, .. }
        | Event::Joined { buffer }
        | Event::Left { buffer }
        | Event::Topic { buffer, .. }
        | Event::Members { buffer, .. }
        | Event::MemberJoined { buffer, .. }
        | Event::MemberLeft { buffer, .. }
        | Event::MemberChanged { buffer, .. }
        | Event::Typing { buffer, .. }
        | Event::ReadMarker { buffer, .. }
        | Event::Sent { buffer, .. } => Some(buffer),
    }
}

fn event_network(event: &Event) -> &NetworkId {
    match event {
        Event::Status { network, .. }
        | Event::Capabilities { network, .. }
        | Event::OwnNick { network, .. }
        | Event::NickStatus { network, .. }
        | Event::ChannelList { network, .. } => network,
        Event::Line(line) | Event::Replayed(line) => &line.buffer.network,
        Event::AutojoinRetired(buffer)
        | Event::History { buffer, .. }
        | Event::Backfill { buffer, .. }
        | Event::Around { buffer, .. }
        | Event::Joined { buffer }
        | Event::Left { buffer }
        | Event::Topic { buffer, .. }
        | Event::Members { buffer, .. }
        | Event::MemberJoined { buffer, .. }
        | Event::MemberLeft { buffer, .. }
        | Event::MemberChanged { buffer, .. }
        | Event::Typing { buffer, .. }
        | Event::ReadMarker { buffer, .. }
        | Event::Sent { buffer, .. } => &buffer.network,
    }
}

fn convert_network_config(
    config: IrcNetworkConfig,
    credentials: &sign_in::ProviderSlot,
) -> Result<NetworkConfig, ChannelsError> {
    let IrcNetworkConfig {
        id,
        name,
        host,
        port,
        tls,
        nickname,
        alt_nicks,
        username,
        realname,
        sasl,
        channels,
        auto_connect,
        highlights,
        ca_fingerprint,
        path,
    } = config;
    if id.trim().is_empty() {
        return Err(ChannelsError::EmptyNetworkId);
    }
    if host.trim().is_empty() {
        return Err(ChannelsError::EmptyHost);
    }
    if nickname.trim().is_empty() {
        return Err(ChannelsError::EmptyNickname);
    }
    if !valid_name(&nickname) || alt_nicks.iter().any(|nick| !valid_name(nick)) {
        return Err(ChannelsError::InvalidNickname);
    }
    if !username.is_empty() && !valid_key(&username) {
        return Err(ChannelsError::InvalidUsername);
    }
    if !valid_realname(&realname) {
        return Err(ChannelsError::InvalidRealname);
    }
    for entry in &channels {
        validate_autojoin(entry)?;
    }
    if sasl && !tls {
        return Err(ChannelsError::SaslRequiresTls);
    }
    if ca_fingerprint.is_some() && !tls {
        return Err(ChannelsError::CaFingerprintRequiresTls);
    }
    // REQ-02: trust evaluation never fetches anything, so TLS always uses
    // the verified direct route: the pinned root, or offline system trust.
    // Plaintext has no trust at all, so only a loopback server may use it.
    let route = match (tls, ca_fingerprint) {
        (false, _) if !is_loopback(&host) => {
            return Err(ChannelsError::PlainTextRequiresLoopback);
        }
        (false, _) => Route::Direct,
        (true, None) => Route::DirectVerified { ca: None },
        (true, Some(pin)) => Route::DirectVerified {
            ca: Some(
                PrivateCa::from_fingerprint(&pin)
                    .map_err(|_| ChannelsError::InvalidCaFingerprint)?,
            ),
        },
    };
    match path {
        NetworkPath::ExistingNetwork => {}
        NetworkPath::Embedded { .. } => return Err(ChannelsError::UnsupportedNetworkPath),
    }
    let sasl = sasl.then(|| Sasl {
        username: String::new(),
        password: String::new(),
        password_file: None,
        external: false,
        credential: Some(sign_in::source(credentials, &id)),
    });
    Ok(NetworkConfig {
        id: NetworkId(id),
        name,
        host,
        port,
        tls,
        accept_invalid_certs: false,
        nickname,
        alt_nicks,
        username,
        realname,
        password: String::new(),
        sasl,
        channels,
        auto_connect,
        highlights,
        ca_cert: None,
        client_cert: None,
        client_key: None,
        route,
        normalise_sasl_outcomes: true,
        generation: 0,
    })
}

/// Whether `host` names this device, where plaintext IRC stays local. The
/// iOS test stub listens on loopback.
fn is_loopback(host: &str) -> bool {
    // Accept exactly one pair of brackets around an IPv6 literal.
    let host = match host.strip_prefix('[') {
        Some(inner) => inner.strip_suffix(']').unwrap_or(host),
        None => host,
    };
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

/// A channel or nick name must not carry the characters that separate IRC
/// protocol fields: an empty value, a leading colon, whitespace, a control
/// character or a comma.
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with(':')
        && !name.chars().any(|character| {
            character.is_whitespace() || character.is_control() || character == ','
        })
}

/// A channel key or username is one IRC parameter: no whitespace, no control
/// character and no leading colon, and not empty when set.
fn valid_key(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with(':')
        && !key.chars().any(|character| {
            character.is_whitespace() || character.is_control() || character == ','
        })
}

/// A realname may contain spaces but not control characters.
fn valid_realname(realname: &str) -> bool {
    !realname.chars().any(char::is_control)
}

/// An autojoin entry is `#channel` or `#channel key`; each part is validated
/// as the field it becomes.
fn validate_autojoin(entry: &str) -> Result<(), ChannelsError> {
    // Whitespace separates the channel from its key, so a CR, LF or NUL in
    // the entry is never a separator we accept.
    if entry
        .chars()
        .any(|character| matches!(character, '\r' | '\n' | '\0'))
    {
        return Err(ChannelsError::InvalidChannelName);
    }
    let mut parts = entry.split_whitespace();
    let Some(channel) = parts.next() else {
        return Err(ChannelsError::InvalidChannelName);
    };
    if !valid_name(channel) {
        return Err(ChannelsError::InvalidChannelName);
    }
    if let Some(key) = parts.next()
        && !valid_key(key)
    {
        return Err(ChannelsError::InvalidKey);
    }
    if parts.next().is_some() {
        return Err(ChannelsError::InvalidKey);
    }
    Ok(())
}

/// Whether a query target is actually a channel name. The runtime knows the
/// negotiated channel prefixes; these are the common ones.
fn channel_shaped(name: &str) -> bool {
    name.starts_with(['#', '&', '+', '!'])
}

fn valid_reason(reason: &str) -> bool {
    !reason
        .chars()
        .any(|character| matches!(character, '\r' | '\n' | '\0'))
}

/// Whether `text` holds a bare carriage return: a CR not followed by LF.
/// A CRLF pair is a line break, which message text may contain.
fn has_bare_cr(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes
        .iter()
        .enumerate()
        .any(|(at, byte)| *byte == b'\r' && bytes.get(at + 1) != Some(&b'\n'))
}

#[cfg(test)]
fn convert_buffer_key(buffer: IrcBufferKey) -> Result<BufferKey, ChannelsError> {
    if buffer.network_id.trim().is_empty() {
        return Err(ChannelsError::EmptyNetworkId);
    }
    let target = match buffer.target {
        IrcTarget::Server => Target::Server,
        IrcTarget::Channel { name } => {
            if name.trim().is_empty() {
                return Err(ChannelsError::EmptyChannel);
            }
            Target::Channel(name)
        }
        IrcTarget::Query { nick } => {
            if nick.trim().is_empty() {
                return Err(ChannelsError::EmptyNickname);
            }
            Target::Query(nick)
        }
    };
    Ok(BufferKey {
        network: NetworkId(buffer.network_id),
        target,
    })
}

/// The newest line identity held for display, skipping folded entries, or
/// `None` when nothing visible is held. It always matches
/// `lines(Newest).last()`.
fn newest_seq(buffer: &Buffer) -> Option<i64> {
    buffer
        .entries
        .iter()
        .rev()
        .find(|entry| !buffer.folded.contains(&entry.seq))
        .map(|entry| entry.seq)
}

/// Whether any visible unread entry sits chronologically after `visible_seq`,
/// or `visible_seq` is no longer present while visible unread entries remain.
/// Earlier backfill (read or unread, including outside Swift's bounded window)
/// sits before `visible_seq` and therefore never vetoes a receipt at the bottom.
fn has_unread_after(buffer: &Buffer, visible_seq: i64) -> bool {
    if buffer.unread_entries.is_empty() {
        return false;
    }
    let mut saw_unread = false;
    for entry in buffer.entries.iter().rev() {
        if buffer.folded.contains(&entry.seq) {
            continue;
        }
        if entry.seq == visible_seq {
            return saw_unread;
        }
        if buffer.unread_entries.contains(&entry.seq) {
            saw_unread = true;
        }
    }
    saw_unread
}

fn build_snapshot(model: &mut ChannelsModel) -> ChannelsSnapshot {
    let ChannelsModel {
        irc_state,
        reactions,
        buffers: ids,
        ..
    } = model;
    let networks = irc_state
        .networks()
        .iter()
        .map(|network| {
            let supported = reactions
                .get(&network.id)
                .is_some_and(|reactions| reactions.supported(&network.id));
            convert_network(network, supported)
        })
        .collect();
    let buffers = irc_state
        .buffers()
        .map(|(key, buffer)| {
            let id = ids.id(key);
            convert_buffer(id, key, buffer)
        })
        .collect();
    ChannelsSnapshot { networks, buffers }
}

fn convert_network(network: &Network, reactions_supported: bool) -> IrcNetworkState {
    IrcNetworkState {
        id: network.id.0.clone(),
        name: network.name.clone(),
        nick: network.nick.clone(),
        status: convert_status(&network.status),
        reactions_supported,
        caps: network.caps.clone(),
    }
}

fn convert_buffer(id: u64, key: &BufferKey, buffer: &Buffer) -> IrcBufferState {
    IrcBufferState {
        id,
        key: IrcBufferKey {
            network_id: key.network.0.clone(),
            target: convert_target(&key.target),
        },
        topic: buffer.topic.as_ref().map(|topic| topic.text.clone()),
        joined: buffer.joined,
        unread_count: buffer.unread as u64,
        mention_count: buffer.highlights as u64,
        newest_seq: newest_seq(buffer),
        history_state: convert_history_state(buffer.history.state),
    }
}

/// A window of visible lines in display order. Folded lines are skipped, as
/// are the reactions of the buffered entries they hide. The anchor is a line
/// identity; its position in the buffer decides the slice, so an insertion in
/// the middle cannot shift the page.
fn convert_window(
    state: &IrcState,
    reactions: &BTreeMap<NetworkId, Reactions>,
    key: &BufferKey,
    buffer: &Buffer,
    anchor: IrcLineAnchor,
    limit: usize,
) -> Result<Vec<IrcTranscriptLine>, ChannelsError> {
    let shown = reactions
        .get(&key.network)
        .map(|reactions| reactions.shown(key, buffer))
        .unwrap_or_default();
    let unread = buffer.shown_unread();
    let mentions = buffer_mentions(state, key, buffer);
    let visible: Vec<&Entry> = buffer
        .entries
        .iter()
        .filter(|entry| !buffer.folded.contains(&entry.seq))
        .collect();
    let selected: &[&Entry] = match anchor {
        IrcLineAnchor::Newest => &visible[visible.len().saturating_sub(limit)..],
        IrcLineAnchor::Before { seq } => {
            let at = position(&visible, seq)?;
            &visible[at.saturating_sub(limit)..at]
        }
        IrcLineAnchor::After { seq } => {
            let at = position(&visible, seq)?;
            let start = at + 1;
            &visible[start..(start + limit).min(visible.len())]
        }
    };
    Ok(selected
        .iter()
        .map(|entry| convert_entry(entry, unread.contains(&entry.seq), &mentions, &shown))
        .collect())
}

/// The display position of the line identity `seq`, or an error when that
/// line is no longer held.
fn position(visible: &[&Entry], seq: i64) -> Result<usize, ChannelsError> {
    visible
        .iter()
        .position(|entry| entry.seq == seq)
        .ok_or(ChannelsError::AnchorNotFound)
}

fn buffer_mentions(state: &IrcState, key: &BufferKey, buffer: &Buffer) -> Mentions {
    let mut nicks: Vec<&str> = buffer.members.iter().map(|m| m.nick.as_str()).collect();
    if let Target::Query(nick) = &key.target {
        nicks.push(nick.as_str());
    }
    if let Some(own) = state.nick(&key.network) {
        nicks.push(own);
    }
    Mentions::new(nicks)
}

fn convert_entry(
    entry: &Entry,
    unread: bool,
    mentions: &Mentions,
    shown: &subspace_irc_core::reactions::Shown,
) -> IrcTranscriptLine {
    let styled = styled::with_refs(&entry.line.text, mentions);
    let runs = build_styled_runs(&styled);
    let reactions = shown
        .get(&entry.seq)
        .map(|list| list.iter().map(convert_reaction_summary).collect())
        .unwrap_or_default();
    IrcTranscriptLine {
        seq: entry.seq,
        msgid: entry.line.id.clone(),
        reply_to: entry.line.reply_to.clone(),
        timestamp_epoch_secs: entry.line.time.timestamp(),
        kind: convert_line_kind(entry.line.kind),
        from: entry.line.from.clone(),
        account: entry.line.account.clone(),
        highlight: entry.highlight,
        own: entry.line.own,
        unread,
        plain_text: styled.text,
        runs,
        reactions,
    }
}

fn build_styled_runs(styled: &Styled) -> Vec<IrcStyledRun> {
    if styled.text.is_empty() {
        return Vec::new();
    }
    let mut runs = Vec::new();
    let mut cursor = 0;
    for (range, style) in &styled.runs {
        let start = range.start.min(styled.text.len());
        let end = range.end.min(styled.text.len());
        if start > cursor {
            runs.push(plain_run(&styled.text[cursor..start]));
        }
        let clamped_start = start.max(cursor);
        if clamped_start < end {
            runs.push(styled_run(
                &styled.text[clamped_start..end],
                *style,
                clamped_start..end,
                &styled.links,
                &styled.refs,
            ));
            cursor = end;
        }
    }
    if cursor < styled.text.len() {
        runs.push(plain_run(&styled.text[cursor..]));
    }
    runs
}

fn plain_run(text: &str) -> IrcStyledRun {
    IrcStyledRun {
        text: text.to_owned(),
        bold: false,
        italic: false,
        underline: false,
        strikethrough: false,
        monospace: false,
        colour: None,
        link_url: None,
        reference: None,
    }
}

fn styled_run(
    text: &str,
    style: RunStyle,
    range: Range<usize>,
    links: &[(Range<usize>, String)],
    refs: &[(Range<usize>, Ref)],
) -> IrcStyledRun {
    let link_url = style
        .link
        .then(|| {
            links
                .iter()
                .find(|(r, _)| r.start <= range.start && range.end <= r.end)
                .map(|(_, url)| url.clone())
        })
        .flatten();
    let reference = style
        .reference
        .then(|| {
            refs.iter()
                .find(|(r, _)| r.start <= range.start && range.end <= r.end)
                .map(|(_, found)| convert_reference(found))
        })
        .flatten();
    IrcStyledRun {
        text: text.to_owned(),
        bold: style.bold,
        italic: style.italic,
        underline: style.underline,
        strikethrough: style.strikethrough,
        monospace: style.monospace,
        colour: style.colour.map(convert_colour),
        link_url,
        reference,
    }
}

fn convert_colour(colour: Colour) -> IrcColour {
    match colour {
        Colour::Strong => IrcColour::Strong,
        Colour::Blue => IrcColour::Blue,
        Colour::Green => IrcColour::Green,
        Colour::Red => IrcColour::Red,
        Colour::Orange => IrcColour::Orange,
        Colour::Magenta => IrcColour::Magenta,
        Colour::Yellow => IrcColour::Yellow,
        Colour::Cyan => IrcColour::Cyan,
        Colour::Muted => IrcColour::Muted,
    }
}

fn convert_reference(found: &Ref) -> IrcReference {
    match found {
        Ref::Channel(name) => IrcReference::Channel { name: name.clone() },
        Ref::Nick(nick) => IrcReference::Nick { nick: nick.clone() },
        Ref::Thread(channel, msgid) => IrcReference::Thread {
            channel: channel.clone(),
            msgid: msgid.clone(),
        },
        Ref::Issue(id) => IrcReference::Issue { id: id.clone() },
        Ref::Decision(id) => IrcReference::Decision { id: id.clone() },
        Ref::Document(doc) => IrcReference::Document {
            identifier: doc.identifier.clone(),
            revision: doc.revision,
            url: doc.url(),
        },
        Ref::PullRequest(pr) => IrcReference::PullRequest {
            key: pr.key.clone(),
            url: pr.url.clone(),
        },
    }
}

fn convert_reaction_summary(summary: &ReactionSummary) -> IrcReactionSummary {
    IrcReactionSummary {
        reaction: summary.reaction.clone(),
        count: summary.count() as u64,
        mine: summary.mine(),
        stops_agent: summary.stops_agent,
        reactors: summary
            .reactors
            .iter()
            .map(|reactor| IrcReactor {
                nick: reactor.nick.clone(),
                account: reactor.account.clone(),
                own: reactor.own,
            })
            .collect(),
    }
}

fn convert_member(member: &Member) -> IrcMember {
    IrcMember {
        nick: member.nick.clone(),
        prefixes: member.prefixes.clone(),
        away: member.away,
        account: member.account.clone(),
    }
}

fn convert_target(target: &Target) -> IrcTarget {
    match target {
        Target::Server => IrcTarget::Server,
        Target::Channel(name) => IrcTarget::Channel { name: name.clone() },
        Target::Query(nick) => IrcTarget::Query { nick: nick.clone() },
    }
}

fn convert_status(status: &ConnectionStatus) -> IrcConnectionStatus {
    match status {
        ConnectionStatus::Disconnected => IrcConnectionStatus::Disconnected,
        ConnectionStatus::Connecting => IrcConnectionStatus::Connecting,
        ConnectionStatus::Registering => IrcConnectionStatus::Registering,
        ConnectionStatus::Connected { nick } => {
            IrcConnectionStatus::Connected { nick: nick.clone() }
        }
        ConnectionStatus::Reconnecting {
            attempt,
            delay_secs,
            error,
        } if sign_in::is_refusal(error) => IrcConnectionStatus::SignInRefused {
            attempt: *attempt,
            delay_secs: *delay_secs,
        },
        ConnectionStatus::Reconnecting {
            attempt,
            delay_secs,
            error,
        } => IrcConnectionStatus::Reconnecting {
            attempt: *attempt,
            delay_secs: *delay_secs,
            error: error.clone(),
        },
        ConnectionStatus::Failed { error } => IrcConnectionStatus::Failed {
            error: error.clone(),
        },
    }
}

fn convert_history_state(state: HistoryState) -> IrcHistoryState {
    match state {
        HistoryState::Idle => IrcHistoryState::Idle,
        HistoryState::Loading => IrcHistoryState::Loading,
        HistoryState::Complete => IrcHistoryState::Complete,
    }
}

fn convert_line_kind(kind: LineKind) -> IrcLineKind {
    match kind {
        LineKind::Privmsg => IrcLineKind::Privmsg,
        LineKind::Notice => IrcLineKind::Notice,
        LineKind::Action => IrcLineKind::Action,
        LineKind::Join => IrcLineKind::Join,
        LineKind::Part => IrcLineKind::Part,
        LineKind::Quit => IrcLineKind::Quit,
        LineKind::Kick => IrcLineKind::Kick,
        LineKind::Nick => IrcLineKind::Nick,
        LineKind::Topic => IrcLineKind::Topic,
        LineKind::Mode => IrcLineKind::Mode,
        LineKind::Invite => IrcLineKind::Invite,
        LineKind::Info => IrcLineKind::Info,
        LineKind::Error => IrcLineKind::Error,
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::atomic::Ordering;
    use std::sync::{Arc, Condvar, Mutex, Weak, mpsc};
    use std::time::{Duration, Instant};

    use sha2::Digest as _;

    use super::{
        ChannelsClient, ChannelsError, ChannelsObserver, ChannelsSnapshot, IrcBufferKey, IrcColour,
        IrcConnectionStatus, IrcLineAnchor, IrcNetworkConfig, IrcReference, IrcTarget,
        IrcTranscriptLine, NetworkPath,
    };

    const WAIT: Duration = Duration::from_secs(15);

    #[tokio::test]
    async fn failed_write_completes_only_the_corresponding_send_as_uncertain() {
        let client = ChannelsClient::new().unwrap();
        let (first, first_result) = tokio::sync::oneshot::channel();
        let (second, mut second_result) = tokio::sync::oneshot::channel();
        {
            let mut pending = client.inner.pending_sends.lock().unwrap();
            for (id, sender) in [(1, first), (2, second)] {
                pending.insert(
                    id,
                    super::PendingSend {
                        network: subspace_client_irc::NetworkId("local".into()),
                        generation: 1,
                        sender,
                    },
                );
            }
        }
        super::complete_send(
            &client.inner,
            1,
            &subspace_client_irc::SendResult::Uncertain("write failed".into()),
        );
        assert_eq!(
            first_result.await.unwrap(),
            super::IrcSendOutcome::Uncertain
        );
        assert!(second_result.try_recv().is_err());
    }

    #[tokio::test]
    async fn removing_network_completes_accepted_send_as_uncertain() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let (sender, result) = tokio::sync::oneshot::channel();
        client.inner.pending_sends.lock().unwrap().insert(
            1,
            super::PendingSend {
                network: subspace_client_irc::NetworkId("local".into()),
                generation,
                sender,
            },
        );
        client.configure_networks(vec![], vec![]).unwrap();
        assert_eq!(result.await.unwrap(), super::IrcSendOutcome::Uncertain);
    }

    #[test]
    fn a_send_is_answered_only_after_its_updates_are_applied() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let (sender, mut answer) = tokio::sync::oneshot::channel();
        let network = subspace_client_irc::NetworkId("local".into());
        // Filed under another network, so the offline network's own status
        // updates, which the pump may apply meanwhile, cannot answer it.
        client.inner.pending_sends.lock().unwrap().insert(
            1,
            super::PendingSend {
                network: subspace_client_irc::NetworkId("elsewhere".into()),
                generation,
                sender,
            },
        );
        let updates = vec![(
            Some(generation),
            subspace_client_irc::Update::Event(subspace_client_irc::Event::Sent {
                buffer: subspace_client_irc::BufferKey {
                    network,
                    target: subspace_client_irc::Target::Channel("#general".into()),
                },
                id: 1,
                result: subspace_client_irc::SendResult::Written,
            }),
        )];

        let model = client.inner.model.lock().unwrap();
        let inner = Arc::clone(&client.inner);
        let drain = std::thread::spawn(move || super::process_updates(&inner, updates));
        std::thread::sleep(Duration::from_millis(100));
        assert!(
            answer.try_recv().is_err(),
            "answered before the model took the updates"
        );
        drop(model);
        drain.join().unwrap();
        assert_eq!(answer.try_recv(), Ok(super::IrcSendOutcome::Sent));
    }

    #[test]
    fn a_stopped_runtime_leaves_the_configuration_unchanged() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let before = client.snapshot();
        client.shutdown();
        assert!(matches!(
            client.configure_networks(vec![], vec![]),
            Err(ChannelsError::RuntimeStopped)
        ));
        assert_eq!(client.snapshot(), before);
        assert_eq!(client.inner.model.lock().unwrap().configs.len(), 1);
    }

    #[test]
    fn removing_a_network_clears_its_reactions() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client
            .configure_networks(vec![config.clone()], vec![])
            .unwrap();
        {
            let mut model = client.inner.model.lock().unwrap();
            let generation = model.configs.values().next().unwrap().generation;
            super::apply_updates(
                &mut model,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::ReactionSupport {
                        network: subspace_client_irc::NetworkId("local".into()),
                        supported: true,
                    },
                )],
                chrono::Utc::now(),
            );
        }
        assert!(client.snapshot().networks[0].reactions_supported);
        client.configure_networks(vec![], vec![]).unwrap();
        client.configure_networks(vec![config], vec![]).unwrap();
        assert!(!client.snapshot().networks[0].reactions_supported);
    }

    #[test]
    fn a_stopped_runtime_leaves_history_and_read_state_unchanged() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        client
            .open_query("local".to_owned(), "bob".to_owned())
            .unwrap();
        let deadline = Instant::now() + WAIT;
        while history_state(&client.snapshot()).is_none() {
            assert!(Instant::now() < deadline, "no query buffer");
            std::thread::sleep(Duration::from_millis(5));
        }
        let line: subspace_client_irc::Line = serde_json::from_value(serde_json::json!({
            "buffer": {"network": "local", "target": {"Query": "bob"}},
            "id": "m1",
            "time": "2026-12-09T12:00:00Z",
            "kind": "Privmsg",
            "from": "bob",
            "account": null,
            "text": "hello",
            "highlight": false,
            "own": false,
        }))
        .unwrap();
        {
            let mut model = client.inner.model.lock().unwrap();
            let generation = model.configs.values().next().unwrap().generation;
            super::apply_updates(
                &mut model,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(line)),
                )],
                chrono::Utc::now(),
            );
        }
        client.shutdown();
        let before = client.snapshot();
        let id = before
            .buffers
            .iter()
            .find(|buffer| buffer.key == bob())
            .map(|buffer| buffer.id)
            .unwrap();
        assert!(matches!(
            client.load_history(id, 50),
            Err(ChannelsError::RuntimeStopped)
        ));
        assert!(matches!(
            client.mark_read(id),
            Err(ChannelsError::RuntimeStopped)
        ));
        assert_eq!(client.snapshot(), before);
        let buffer = before.buffers.iter().find(|buffer| buffer.key == bob());
        assert_eq!(buffer.map(|buffer| buffer.unread_count), Some(1));
    }

    #[test]
    fn the_pump_expires_typing_and_takes_request_endings() {
        use subspace_irc_core::test_support::fixtures::at;
        use subspace_irc_core::test_support::requests::{
            joined, live, progress, request, room, ship,
        };

        let client = ChannelsClient::new().unwrap();
        {
            let mut model = client.inner.model.lock().unwrap();
            let mut state = joined(vec![ship()]);
            live(
                &mut state,
                [
                    request(&room(), "first", 1),
                    progress(&room(), "first", "completed", 2),
                ],
            );
            state.apply(
                subspace_client_irc::Event::Typing {
                    buffer: room(),
                    nick: "astra".into(),
                    state: subspace_client_irc::Typing::Active,
                },
                at(3),
            );
            model.irc_state = state;
        }
        super::wake_pump(&client.inner);
        let deadline = Instant::now() + WAIT;
        loop {
            let mut model = client.inner.model.lock().unwrap();
            let typing = model
                .irc_state
                .buffer(&room())
                .is_some_and(|buffer| !buffer.typing.is_empty());
            if !typing {
                // The pump expires typing and takes endings in one pass.
                assert!(model.irc_state.take_endings().is_empty());
                break;
            }
            drop(model);
            assert!(Instant::now() < deadline, "typing never expired");
            std::thread::sleep(Duration::from_millis(5));
        }
        client.shutdown();
    }

    /// Every delivery, with the name of the thread that made it and the
    /// snapshot the observer read then.
    #[derive(Default)]
    struct DeliveryLog(Mutex<Vec<(Option<String>, ChannelsSnapshot)>>);

    impl DeliveryLog {
        fn deliveries(&self) -> Vec<(Option<String>, ChannelsSnapshot)> {
            self.0.lock().unwrap().clone()
        }

        fn wait_until(&self, predicate: impl Fn(&[(Option<String>, ChannelsSnapshot)]) -> bool) {
            let deadline = Instant::now() + WAIT;
            while !predicate(&self.deliveries()) {
                assert!(
                    Instant::now() < deadline,
                    "timed out: {:?}",
                    self.deliveries()
                );
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    struct LoggingObserver {
        log: Arc<DeliveryLog>,
        client: Mutex<Weak<ChannelsClient>>,
    }

    impl ChannelsObserver for LoggingObserver {
        fn on_change(&self, _change: super::ChannelsChange) {
            let thread = std::thread::current().name().map(str::to_owned);
            let snapshot = self
                .client
                .lock()
                .ok()
                .and_then(|client| client.upgrade())
                .map(|client| client.snapshot());
            if let Some(snapshot) = snapshot {
                self.log.0.lock().unwrap().push((thread, snapshot));
            }
        }
    }

    struct SharedLog(Arc<LoggingObserver>);

    impl ChannelsObserver for SharedLog {
        fn on_change(&self, change: super::ChannelsChange) {
            self.0.on_change(change);
        }
    }

    fn bob() -> IrcBufferKey {
        IrcBufferKey {
            network_id: "local".to_owned(),
            target: IrcTarget::Query {
                nick: "bob".to_owned(),
            },
        }
    }

    fn history_state(snapshot: &ChannelsSnapshot) -> Option<super::IrcHistoryState> {
        snapshot
            .buffers
            .iter()
            .find(|buffer| buffer.key == bob())
            .map(|buffer| buffer.history_state)
    }

    #[test]
    fn one_delivery_thread_delivers_changes_in_order() {
        let log = Arc::new(DeliveryLog::default());
        let client = ChannelsClient::new().unwrap();
        let observer = Arc::new(LoggingObserver {
            log: Arc::clone(&log),
            client: Mutex::new(Weak::new()),
        });
        *observer.client.lock().unwrap() = Arc::downgrade(&client);
        client.set_observer(Some(Box::new(SharedLog(Arc::clone(&observer)))));
        log.wait_until(|deliveries| deliveries.len() == 1);
        assert_eq!(log.deliveries()[0].1, ChannelsSnapshot::default());

        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        client
            .open_query("local".to_owned(), "bob".to_owned())
            .unwrap();
        log.wait_until(|deliveries| {
            deliveries
                .last()
                .is_some_and(|(_, last)| history_state(last).is_some())
        });
        let id = client
            .snapshot()
            .buffers
            .iter()
            .find(|buffer| buffer.key == bob())
            .map(|buffer| buffer.id)
            .unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let line = |n: i64| -> subspace_client_irc::Line {
            serde_json::from_value(serde_json::json!({
                "buffer": {"network": "local", "target": {"Query": "bob"}},
                "id": format!("m{n}"),
                "time": format!("2026-12-09T10:00:0{n}.000Z"),
                "kind": "Privmsg",
                "from": "bob",
                "account": null,
                "text": format!("line {n}"),
                "highlight": false,
                "own": false,
            }))
            .unwrap()
        };
        let newest = |snapshot: &ChannelsSnapshot| {
            snapshot
                .buffers
                .iter()
                .find(|buffer| buffer.id == id)
                .and_then(|buffer| buffer.newest_seq)
        };

        // Inject one line at a time and wait for a delivery that shows it.
        // A reordered callback would have to deliver an older snapshot than
        // the one just recorded.
        let mut expected = Vec::new();
        for n in 1..=5 {
            super::process_updates(
                &client.inner,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(line(n))),
                )],
            );
            let current = newest(&client.snapshot()).unwrap();
            expected.push(current);
            log.wait_until(|deliveries| {
                deliveries.last().and_then(|(_, snapshot)| newest(snapshot)) == Some(current)
            });
        }
        assert!(
            expected.windows(2).all(|pair| pair[0] < pair[1]),
            "the injected lines did not advance in order: {expected:?}"
        );

        let deliveries = log.deliveries();
        assert!(
            deliveries
                .iter()
                .all(|(thread, _)| thread.as_deref() == Some("subspace-mobile-channels-delivery")),
            "delivered off the delivery thread: {:?}",
            deliveries
                .iter()
                .map(|(thread, _)| thread)
                .collect::<Vec<_>>()
        );
        assert_eq!(deliveries[0].1, ChannelsSnapshot::default());
        assert_eq!(
            deliveries.last().map(|(_, last)| last),
            Some(&client.snapshot()),
            "the last delivery must match the current state"
        );

        let count = deliveries.len();
        client.shutdown();
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(
            log.deliveries().len(),
            count,
            "the observer saw state change after shutdown"
        );
    }

    #[test]
    fn identical_pins_produce_equivalent_network_configuration() {
        let mut config = local_network_config(6697);
        config.tls = true;
        config.ca_fingerprint = Some("ab".repeat(32));
        let first = super::convert_network_config(config.clone(), &Default::default()).unwrap();
        let second = super::convert_network_config(config.clone(), &Default::default()).unwrap();
        assert_eq!(first, second);
        config.ca_fingerprint = Some("cd".repeat(32));
        assert_ne!(
            first,
            super::convert_network_config(config, &Default::default()).unwrap()
        );
    }

    #[test]
    fn observer_never_delivers_an_older_configuration_last() {
        struct Observer {
            entered: mpsc::Sender<()>,
            release: Mutex<mpsc::Receiver<()>>,
            delivered: Mutex<Vec<String>>,
            changed: mpsc::Sender<()>,
            client: Mutex<Weak<ChannelsClient>>,
        }

        impl ChannelsObserver for Observer {
            fn on_change(&self, _change: super::ChannelsChange) {
                let snapshot = self
                    .client
                    .lock()
                    .ok()
                    .and_then(|client| client.upgrade())
                    .map(|client| client.snapshot());
                let Some(network) = snapshot.as_ref().and_then(|snap| snap.networks.first()) else {
                    return;
                };
                if network.name == "older" {
                    self.entered.send(()).unwrap();
                    self.release.lock().unwrap().recv_timeout(WAIT).unwrap();
                }
                self.delivered.lock().unwrap().push(network.name.clone());
                self.changed.send(()).unwrap();
            }
        }

        struct Shared(Arc<Observer>);
        impl ChannelsObserver for Shared {
            fn on_change(&self, change: super::ChannelsChange) {
                self.0.on_change(change);
            }
        }

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (changed_tx, changed_rx) = mpsc::channel();
        let observer = Arc::new(Observer {
            entered: entered_tx,
            release: Mutex::new(release_rx),
            delivered: Mutex::new(Vec::new()),
            changed: changed_tx,
            client: Mutex::new(Weak::new()),
        });
        let client = ChannelsClient::new().unwrap();
        *observer.client.lock().unwrap() = Arc::downgrade(&client);
        client.set_observer(Some(Box::new(Shared(Arc::clone(&observer)))));
        let other = Arc::clone(&client);
        let thread = std::thread::spawn(move || {
            let mut config = local_network_config(1);
            config.auto_connect = false;
            config.name = "older".to_owned();
            other.configure_networks(vec![config], vec![]).unwrap();
        });
        entered_rx.recv_timeout(WAIT).unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        config.name = "newer".to_owned();
        client.configure_networks(vec![config], vec![]).unwrap();
        release_tx.send(()).unwrap();
        thread.join().unwrap();
        changed_rx.recv_timeout(WAIT).unwrap();
        changed_rx.recv_timeout(WAIT).unwrap();
        client.shutdown();
        let delivered = observer.delivered.lock().unwrap();
        let newer = delivered.iter().position(|name| name == "newer").unwrap();
        assert!(
            delivered[newer + 1..].iter().all(|name| name != "older"),
            "stale configuration delivered after the newer one: {delivered:?}"
        );
    }

    struct TestObserver {
        latest: Mutex<super::ChannelsChange>,
        changed: Condvar,
    }

    impl TestObserver {
        fn new() -> Self {
            Self {
                latest: Mutex::new(super::ChannelsChange::default()),
                changed: Condvar::new(),
            }
        }

        fn wait_until(
            &self,
            predicate: impl Fn(&super::ChannelsChange) -> bool,
        ) -> super::ChannelsChange {
            let deadline = Instant::now() + WAIT;
            let mut guard = self.latest.lock().unwrap();
            while !predicate(&guard) {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for change: {guard:?}"
                );
                let (next, _) = self.changed.wait_timeout(guard, remaining).unwrap();
                guard = next;
            }
            guard.clone()
        }

        fn wait_for_snapshot(
            &self,
            client: &ChannelsClient,
            predicate: impl Fn(&ChannelsSnapshot) -> bool,
        ) -> ChannelsSnapshot {
            let deadline = Instant::now() + WAIT;
            let mut guard = self.latest.lock().unwrap();
            loop {
                let snapshot = client.snapshot();
                if predicate(&snapshot) {
                    return snapshot;
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for snapshot: {snapshot:?}"
                );
                let (next, _) = self.changed.wait_timeout(guard, remaining).unwrap();
                guard = next;
            }
        }

        fn wait_for_lines(
            &self,
            client: &ChannelsClient,
            buffer: u64,
            predicate: impl Fn(&[IrcTranscriptLine]) -> bool,
        ) -> Vec<IrcTranscriptLine> {
            let deadline = Instant::now() + WAIT;
            let mut guard = self.latest.lock().unwrap();
            loop {
                let lines = client
                    .lines(buffer, IrcLineAnchor::Newest, 50)
                    .unwrap_or_default();
                if predicate(&lines) {
                    return lines;
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for lines: {lines:?}"
                );
                let (next, _) = self.changed.wait_timeout(guard, remaining).unwrap();
                guard = next;
            }
        }
    }

    /// Waits for the `local` network to be connected.
    fn wait_for_connection(client: &ChannelsClient) {
        let deadline = Instant::now() + WAIT;
        loop {
            let connected = client.snapshot().networks.iter().any(|network| {
                network.id == "local"
                    && matches!(network.status, IrcConnectionStatus::Connected { .. })
            });
            if connected {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for connection"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// Waits for a visible buffer with `target` whose state satisfies
    /// `ready`, then returns its opaque id.
    fn wait_for_buffer_id(
        client: &ChannelsClient,
        target: IrcTarget,
        ready: impl Fn(&super::IrcBufferState) -> bool,
    ) -> u64 {
        let deadline = Instant::now() + WAIT;
        loop {
            if let Some(buffer) = client
                .snapshot()
                .buffers
                .into_iter()
                .find(|buffer| buffer.key.target == target && ready(buffer))
            {
                return buffer.id;
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for buffer {target:?}"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    impl ChannelsObserver for TestObserver {
        fn on_change(&self, change: super::ChannelsChange) {
            if let Ok(mut guard) = self.latest.lock() {
                *guard = change;
                self.changed.notify_all();
            }
        }
    }

    struct SharedObserver(Arc<TestObserver>);

    impl ChannelsObserver for SharedObserver {
        fn on_change(&self, change: super::ChannelsChange) {
            self.0.on_change(change);
        }
    }

    struct ThreadObserver {
        threads: Mutex<Vec<std::thread::ThreadId>>,
        changed: Condvar,
    }

    impl ThreadObserver {
        fn new() -> Self {
            Self {
                threads: Mutex::new(Vec::new()),
                changed: Condvar::new(),
            }
        }

        fn wait_for(&self, count: usize) {
            let deadline = Instant::now() + WAIT;
            let mut guard = self.threads.lock().unwrap();
            while guard.len() < count {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for {count} callbacks; saw {}",
                    guard.len()
                );
                let (next, _) = self.changed.wait_timeout(guard, remaining).unwrap();
                guard = next;
            }
        }
    }

    impl ChannelsObserver for ThreadObserver {
        fn on_change(&self, _change: super::ChannelsChange) {
            if let Ok(mut threads) = self.threads.lock() {
                threads.push(std::thread::current().id());
                self.changed.notify_all();
            }
        }
    }

    struct SharedThreads(Arc<ThreadObserver>);

    impl ChannelsObserver for SharedThreads {
        fn on_change(&self, change: super::ChannelsChange) {
            self.0.on_change(change);
        }
    }

    #[test]
    fn callers_never_deliver_on_their_own_thread() {
        let (port, sender, server_thread) = spawn_sending_server();
        let observer = Arc::new(ThreadObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedThreads(Arc::clone(&observer)))));
        client
            .configure_networks(vec![local_network_config(port)], vec![])
            .unwrap();
        wait_for_connection(&client);
        client
            .join_channel("local".to_owned(), "#general".to_owned(), None)
            .unwrap();
        sender.send(chat_line(1)).unwrap();
        let channel = wait_for_buffer_id(
            &client,
            IrcTarget::Channel {
                name: "#general".to_owned(),
            },
            |buffer| buffer.newest_seq.is_some_and(|seq| seq >= 1),
        );
        observer.wait_for(1);

        let test_thread = std::thread::current().id();
        let baseline = observer.threads.lock().unwrap().len();
        client.mark_read(channel).unwrap();
        observer.wait_for(baseline + 1);
        client.load_history(channel, 50).unwrap();
        observer.wait_for(baseline + 2);
        let mut config = local_network_config(port);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        observer.wait_for(baseline + 3);

        let threads = observer.threads.lock().unwrap().clone();
        assert!(
            threads.iter().all(|thread| *thread != test_thread),
            "a callback ran on the caller's thread"
        );

        client.shutdown();
        drop(sender);
        server_thread.join().unwrap();
    }

    #[test]
    fn slow_observer_does_not_block_reduction() {
        let (port, sender, server_thread) = spawn_sending_server();
        let observer = Arc::new(TestObserver::new());
        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let slow = Arc::new(SlowObserver {
            inner: Arc::clone(&observer),
            entered: entered_tx,
            release: Mutex::new(release_rx),
            blocked: Mutex::new(false),
        });
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedSlow(Arc::clone(&slow)))));
        client
            .configure_networks(vec![local_network_config(port)], vec![])
            .unwrap();
        observer.wait_for_snapshot(&client, |snap| {
            snap.networks.iter().any(|net| {
                net.id == "local" && matches!(net.status, IrcConnectionStatus::Connected { .. })
            })
        });
        client
            .join_channel("local".to_owned(), "#general".to_owned(), None)
            .unwrap();

        entered_rx
            .recv_timeout(WAIT)
            .expect("the observer should block on the joined channel");
        for n in 1..=6 {
            sender.send(chat_line(n)).unwrap();
        }

        // Reduction must keep going while the callback is blocked.
        let channel = wait_for_buffer_id(
            &client,
            IrcTarget::Channel {
                name: "#general".to_owned(),
            },
            |buffer| buffer.newest_seq.is_some_and(|seq| seq >= 6),
        );

        release_tx.send(()).unwrap();
        observer.wait_until(|change| {
            change.buffers.iter().any(|buffer| {
                buffer.buffer_id == channel && buffer.newest_seq.is_some_and(|seq| seq >= 6)
            })
        });

        client.shutdown();
        drop(sender);
        server_thread.join().unwrap();
    }

    struct SlowObserver {
        inner: Arc<TestObserver>,
        entered: mpsc::Sender<()>,
        release: Mutex<mpsc::Receiver<()>>,
        blocked: Mutex<bool>,
    }

    impl SlowObserver {
        fn on_change(&self, change: super::ChannelsChange) {
            self.inner.on_change(change.clone());
            if change.buffers.is_empty() {
                return;
            }
            let Ok(mut blocked) = self.blocked.lock() else {
                return;
            };
            if *blocked {
                return;
            }
            *blocked = true;
            drop(blocked);
            self.entered.send(()).unwrap();
            self.release.lock().unwrap().recv_timeout(WAIT).unwrap();
        }
    }

    struct SharedSlow(Arc<SlowObserver>);

    impl ChannelsObserver for SharedSlow {
        fn on_change(&self, change: super::ChannelsChange) {
            self.0.on_change(change);
        }
    }

    #[test]
    fn a_channel_keeps_its_buffer_id_when_the_server_changes_case() {
        let (port, sender, server_thread) = spawn_sending_server();
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));
        client
            .configure_networks(vec![local_network_config(port)], vec![])
            .unwrap();
        observer.wait_for_snapshot(&client, |snap| {
            snap.networks.iter().any(|net| {
                net.id == "local" && matches!(net.status, IrcConnectionStatus::Connected { .. })
            })
        });
        client
            .join_channel("local".to_owned(), "#General".to_owned(), None)
            .unwrap();
        let channel = |snap: &ChannelsSnapshot| {
            snap.buffers
                .iter()
                .find(|buffer| {
                    buffer.key.target
                        == (IrcTarget::Channel {
                            name: "#General".to_owned(),
                        })
                })
                .cloned()
        };
        let joined = observer.wait_for_snapshot(&client, |snap| {
            channel(snap).is_some_and(|buffer| buffer.newest_seq.is_some_and(|seq| seq >= 1))
        });
        let id = channel(&joined).unwrap().id;

        sender
            .send(
                "@msgid=m1;time=2026-12-09T12:00:01.000Z :bob!bob@host PRIVMSG #general :hello\r\n"
                    .to_owned(),
            )
            .unwrap();
        let lines = observer.wait_for_lines(&client, id, |lines| {
            lines.iter().any(|line| line.msgid.as_deref() == Some("m1"))
        });
        let after = client.snapshot();
        let buffer = channel(&after).unwrap();
        assert_eq!(buffer.id, id, "a case-only echo must keep the buffer id");
        assert_eq!(
            buffer.key.target,
            IrcTarget::Channel {
                name: "#General".to_owned()
            },
            "the first spelling stays the display name"
        );
        assert_eq!(
            buffer.newest_seq,
            lines.last().map(|line| line.seq),
            "the newest identity is the displayed last line"
        );
        assert_eq!(
            after
                .buffers
                .iter()
                .filter(|buffer| matches!(buffer.key.target, IrcTarget::Channel { .. }))
                .count(),
            1,
            "a case-only echo must not open a second channel buffer"
        );

        client.shutdown();
        drop(sender);
        server_thread.join().unwrap();
    }

    #[test]
    fn a_query_partner_nick_change_opens_a_new_buffer() {
        // The shared IRC client renames members and its query routing on a
        // nick change, but the stored buffer key keeps the old nick. Mobile
        // therefore gives the renamed conversation a new buffer id; this test
        // records that limitation so a core change is noticed.
        let (port, sender, server_thread) = spawn_sending_server();
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));
        client
            .configure_networks(vec![local_network_config(port)], vec![])
            .unwrap();
        observer.wait_for_snapshot(&client, |snap| {
            snap.networks.iter().any(|net| {
                net.id == "local" && matches!(net.status, IrcConnectionStatus::Connected { .. })
            })
        });
        client
            .join_channel("local".to_owned(), "#general".to_owned(), None)
            .unwrap();
        sender
            .send(":bob!bob@host PRIVMSG ada :hello\r\n".to_owned())
            .unwrap();
        let first = observer.wait_for_snapshot(&client, |snap| {
            snap.buffers.iter().any(|buffer| {
                buffer.key.target
                    == (IrcTarget::Query {
                        nick: "bob".to_owned(),
                    })
            })
        });
        let before = first
            .buffers
            .iter()
            .find(|buffer| {
                buffer.key.target
                    == (IrcTarget::Query {
                        nick: "bob".to_owned(),
                    })
            })
            .unwrap()
            .id;

        sender
            .send(":bob!bob@host NICK robert\r\n".to_owned())
            .unwrap();
        sender
            .send(":robert!bob@host PRIVMSG ada :hello again\r\n".to_owned())
            .unwrap();
        let second = observer.wait_for_snapshot(&client, |snap| {
            snap.buffers.iter().any(|buffer| {
                buffer.key.target
                    == (IrcTarget::Query {
                        nick: "robert".to_owned(),
                    })
            })
        });
        let after = second
            .buffers
            .iter()
            .find(|buffer| {
                buffer.key.target
                    == (IrcTarget::Query {
                        nick: "robert".to_owned(),
                    })
            })
            .unwrap()
            .id;
        assert_ne!(
            before, after,
            "the core does not follow nick changes for stored query buffers"
        );
        assert!(
            second.buffers.iter().any(|buffer| {
                buffer.key.target
                    == (IrcTarget::Query {
                        nick: "bob".to_owned(),
                    })
            }),
            "the old query buffer stays until the app forgets it"
        );

        client.shutdown();
        drop(sender);
        server_thread.join().unwrap();
    }

    #[test]
    fn backfilled_windows_keep_display_order() {
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        client
            .open_query("local".to_owned(), "bob".to_owned())
            .unwrap();
        let target = IrcTarget::Query {
            nick: "bob".to_owned(),
        };
        let id = wait_for_buffer_id(&client, target.clone(), |_| true);
        assert_eq!(
            client
                .snapshot()
                .buffers
                .into_iter()
                .find(|buffer| buffer.id == id)
                .unwrap()
                .newest_seq,
            None,
            "an empty buffer has no newest line"
        );

        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let key = super::convert_buffer_key(IrcBufferKey {
            network_id: "local".to_owned(),
            target: target.clone(),
        })
        .unwrap();
        let line = |msgid: &str, time: &str, text: &str| -> subspace_client_irc::Line {
            serde_json::from_value(serde_json::json!({
                "buffer": {"network": "local", "target": {"Query": "bob"}},
                "id": msgid,
                "time": time,
                "kind": "Privmsg",
                "from": "bob",
                "account": null,
                "text": text,
                "highlight": false,
                "own": false,
            }))
            .unwrap()
        };
        for n in 1..=5 {
            super::process_updates(
                &client.inner,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(line(
                        &format!("live-{n}"),
                        &format!("2026-12-09T10:00:0{n}.000Z"),
                        &format!("live-{n}"),
                    ))),
                )],
            );
        }
        super::process_updates(
            &client.inner,
            vec![(
                Some(generation),
                subspace_client_irc::Update::Event(subspace_client_irc::Event::Backfill {
                    buffer: key,
                    lines: vec![
                        line("back-0", "2026-12-09T09:59:00.000Z", "back-0"),
                        line("back-2", "2026-12-09T10:00:02.500Z", "back-2"),
                    ],
                }),
            )],
        );
        observer.wait_until(|change| {
            change
                .buffers
                .iter()
                .any(|buffer| buffer.buffer_id == id && buffer.reset)
        });

        let full = client.lines(id, IrcLineAnchor::Newest, 100).unwrap();
        let texts: Vec<&str> = full.iter().map(|line| line.plain_text.as_str()).collect();
        assert_eq!(
            texts,
            [
                "back-0", "live-1", "live-2", "back-2", "live-3", "live-4", "live-5"
            ],
            "lines come back in display order"
        );
        assert!(
            full.windows(2)
                .all(|pair| pair[0].timestamp_epoch_secs <= pair[1].timestamp_epoch_secs)
        );

        // Page backwards with a limit smaller than the buffer, then forwards.
        let mut before = Vec::new();
        let mut anchor = full.last().unwrap().seq;
        loop {
            let page = client
                .lines(id, IrcLineAnchor::Before { seq: anchor }, 2)
                .unwrap();
            if page.is_empty() {
                break;
            }
            anchor = page[0].seq;
            for line in page.into_iter().rev() {
                before.insert(0, line);
            }
        }
        before.push(full.last().unwrap().clone());
        assert_eq!(before, full, "Before paging must return every line once");

        let mut after = Vec::new();
        let mut anchor = full[0].seq;
        loop {
            let page = client
                .lines(id, IrcLineAnchor::After { seq: anchor }, 2)
                .unwrap();
            if page.is_empty() {
                break;
            }
            anchor = page.last().unwrap().seq;
            after.extend(page);
        }
        assert_eq!(after, full[1..], "After paging must return every line once");

        assert!(matches!(
            client.lines(id, IrcLineAnchor::Before { seq: i64::MIN }, 2),
            Err(ChannelsError::AnchorNotFound)
        ));
        client.shutdown();
    }

    #[test]
    fn pending_changes_coalesce_and_reload_on_overflow() {
        let mut pending = super::PendingChanges {
            limit: 1,
            ..super::PendingChanges::default()
        };
        pending.buffer(1, Some(1), false, false);
        pending.buffer(1, Some(5), false, true);
        pending.buffer(1, Some(3), false, false);
        let coalesced = pending.take().unwrap();
        assert!(!coalesced.reload);
        assert_eq!(coalesced.buffers.len(), 1);
        assert_eq!(coalesced.buffers[0].buffer_id, 1);
        assert_eq!(coalesced.buffers[0].newest_seq, Some(5));
        assert!(
            coalesced.buffers[0].changed_in_place,
            "coalescing dropped an in-place change"
        );

        pending.buffer(2, Some(1), false, false);
        pending.buffer(3, Some(1), false, false);
        let overflow = pending.take().unwrap();
        assert!(overflow.reload, "overflow must ask the observer to reload");
        assert!(overflow.state_changed);
        assert!(overflow.buffers.is_empty());

        pending.state();
        let state = pending.take().unwrap();
        assert!(state.state_changed);
        assert!(!state.reload);
        assert!(pending.take().is_none());
    }

    #[tokio::test]
    async fn removed_network_rejects_sends() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let server = client
            .snapshot()
            .buffers
            .into_iter()
            .find(|buffer| buffer.key.target == IrcTarget::Server)
            .unwrap()
            .id;
        client.configure_networks(vec![], vec![]).unwrap();
        assert!(matches!(
            client.send_message(server, "hello".to_owned(), None).await,
            Err(ChannelsError::BufferNotFound)
        ));
    }

    #[test]
    fn late_events_cannot_restore_removed_network_buffers() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        client.configure_networks(vec![], vec![]).unwrap();
        let buffer = IrcBufferKey {
            network_id: "local".to_owned(),
            target: IrcTarget::Channel {
                name: "#general".to_owned(),
            },
        };
        let mut model = client.inner.model.lock().unwrap();
        let event = subspace_client_irc::Event::Joined {
            buffer: super::convert_buffer_key(buffer).unwrap(),
        };
        assert!(
            !super::apply_updates(
                &mut model,
                vec![(Some(1), subspace_client_irc::Update::Event(event))],
                chrono::Utc::now()
            )
            .changed
        );
        assert!(model.irc_state.buffers().next().is_none());
    }

    #[test]
    fn queued_old_generation_event_cannot_restore_buffer_after_readd() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client
            .configure_networks(vec![config.clone()], vec![])
            .unwrap();
        let old_generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        client
            .configure_networks(vec![config.clone()], vec![])
            .unwrap();
        assert_eq!(
            client
                .inner
                .model
                .lock()
                .unwrap()
                .configs
                .values()
                .next()
                .unwrap()
                .generation,
            old_generation
        );
        let key = super::convert_buffer_key(IrcBufferKey {
            network_id: "local".to_owned(),
            target: IrcTarget::Channel {
                name: "#old".to_owned(),
            },
        })
        .unwrap();
        let old_update = subspace_client_irc::Update::Event(subspace_client_irc::Event::Joined {
            buffer: key.clone(),
        });
        client.configure_networks(vec![], vec![]).unwrap();
        client.configure_networks(vec![config], vec![]).unwrap();

        let mut model = client.inner.model.lock().unwrap();
        let new_generation = model.configs.values().next().unwrap().generation;
        assert_ne!(old_generation, new_generation);
        let stale = super::apply_updates(
            &mut model,
            vec![(Some(old_generation), old_update.clone())],
            chrono::Utc::now(),
        );
        assert!(!stale.changed);
        assert!(model.irc_state.buffer(&key).is_none());
        let current = super::apply_updates(
            &mut model,
            vec![(Some(new_generation), old_update)],
            chrono::Utc::now(),
        );
        assert!(current.changed);
        assert!(current.buffers.contains_key(&key));
        assert!(model.irc_state.buffer(&key).unwrap().joined);
    }

    #[test]
    fn duplicate_network_ids_are_rejected() {
        let client = ChannelsClient::new().unwrap();
        let mut first = local_network_config(1);
        first.auto_connect = false;
        let mut second = first.clone();
        second.name = "Second".to_owned();
        assert!(matches!(
            client.configure_networks(vec![first, second], vec![]),
            Err(ChannelsError::DuplicateNetworkId)
        ));
        assert!(client.snapshot().networks.is_empty());
        client.shutdown();
    }

    #[test]
    fn a_thread_that_cannot_start_stops_the_other() {
        let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let flag = Arc::clone(&finished);
        let result = ChannelsClient::with_threads(
            move |inner| {
                std::thread::Builder::new()
                    .name("test-pump".to_owned())
                    .spawn(move || {
                        super::run_pump(&inner);
                        flag.store(true, Ordering::SeqCst);
                    })
            },
            |_| Err(std::io::Error::other("no delivery thread")),
        );
        assert!(matches!(result, Err(ChannelsError::RuntimeUnavailable)));
        assert!(
            finished.load(Ordering::SeqCst),
            "the pump was detached when delivery could not start"
        );

        let result = ChannelsClient::with_threads(
            |_| Err(std::io::Error::other("no pump thread")),
            |_| Err(std::io::Error::other("no delivery thread")),
        );
        assert!(matches!(result, Err(ChannelsError::RuntimeUnavailable)));
    }

    #[test]
    fn part_channel_checks_the_buffer_and_reason() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let server = client
            .snapshot()
            .buffers
            .into_iter()
            .find(|buffer| buffer.key.target == IrcTarget::Server)
            .map(|buffer| buffer.id)
            .unwrap();
        assert!(matches!(
            client.part_channel(server, "bye".to_owned()),
            Err(ChannelsError::BufferNotAChannel)
        ));

        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        super::process_updates(
            &client.inner,
            vec![(
                Some(generation),
                subspace_client_irc::Update::Event(subspace_client_irc::Event::Joined {
                    buffer: subspace_client_irc::BufferKey {
                        network: subspace_client_irc::NetworkId("local".into()),
                        target: subspace_client_irc::Target::Channel("#general".into()),
                    },
                }),
            )],
        );
        let channel = wait_for_buffer_id(
            &client,
            IrcTarget::Channel {
                name: "#general".to_owned(),
            },
            |_| true,
        );
        for reason in ["bye\r", "bye\0", "bye\n"] {
            assert!(
                matches!(
                    client.part_channel(channel, reason.to_owned()),
                    Err(ChannelsError::InvalidReason)
                ),
                "part accepted reason {reason:?}"
            );
        }
        client
            .part_channel(channel, "bye for now".to_owned())
            .unwrap();
        client.shutdown();
    }

    #[test]
    fn newest_seq_skips_a_folded_tail() {
        let line = |msgid: &str| -> subspace_client_irc::Line {
            serde_json::from_value(serde_json::json!({
                "buffer": {"network": "local", "target": {"Channel": "#general"}},
                "id": msgid,
                "time": "2026-12-09T10:00:00Z",
                "kind": "Privmsg",
                "from": "bob",
                "account": null,
                "text": msgid,
                "highlight": false,
                "own": false,
            }))
            .unwrap()
        };
        let mut buffer = subspace_irc_core::state::Buffer::default();
        for (seq, msgid) in [(1, "m1"), (2, "m2")] {
            buffer.entries.push_back(subspace_irc_core::state::Entry {
                seq,
                line: line(msgid),
                highlight: false,
            });
        }
        buffer.folded.insert(2);
        assert_eq!(
            super::newest_seq(&buffer),
            Some(1),
            "a folded tail must not be the newest visible line"
        );
        assert_eq!(
            super::newest_seq(&subspace_irc_core::state::Buffer::default()),
            None
        );
    }

    #[test]
    fn a_buffer_that_is_not_held_gets_no_id_or_buffer_change() {
        // Idle threads keep the runtime's asynchronous startup status from
        // touching the model while this test checks the backlog.
        let client = ChannelsClient::with_threads(
            |_| {
                std::thread::Builder::new()
                    .name("idle-pump".to_owned())
                    .spawn(|| {})
            },
            |_| {
                std::thread::Builder::new()
                    .name("idle-delivery".to_owned())
                    .spawn(|| {})
            },
        )
        .unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let _ = client.inner.delivery.lock().unwrap().pending.take();
        let before = client.snapshot();
        super::process_updates(
            &client.inner,
            vec![(
                Some(generation),
                subspace_client_irc::Update::ReactionRefused {
                    buffer: subspace_client_irc::BufferKey {
                        network: subspace_client_irc::NetworkId("local".into()),
                        target: subspace_client_irc::Target::Query("ghost".into()),
                    },
                    msgid: "m1".into(),
                    error: subspace_client_irc::ReactionError::NotConnected,
                },
            )],
        );
        assert_eq!(
            client.snapshot(),
            before,
            "an unheld buffer must not allocate an id or appear"
        );
        let pending = client.inner.delivery.lock().unwrap().pending.take();
        assert!(
            pending.is_none_or(|change| change.buffers.is_empty()),
            "an unheld buffer must not report a buffer change"
        );
        client.shutdown();
    }

    #[test]
    fn a_reaction_coalesced_with_a_new_line_marks_the_window_in_place() {
        let (port, sender, server_thread) = spawn_sending_server();
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));
        client
            .configure_networks(vec![local_network_config(port)], vec![])
            .unwrap();
        wait_for_connection(&client);
        client
            .join_channel("local".to_owned(), "#general".to_owned(), None)
            .unwrap();
        let id = wait_for_buffer_id(
            &client,
            IrcTarget::Channel {
                name: "#general".to_owned(),
            },
            |buffer| buffer.newest_seq.is_some(),
        );

        sender
            .send(
                "@msgid=m1;time=2026-12-09T12:00:00.000Z :bob!bob@host PRIVMSG #general :hello\r\n"
                    .to_owned(),
            )
            .unwrap();
        observer.wait_for_lines(&client, id, |lines| {
            lines.iter().any(|line| line.msgid.as_deref() == Some("m1"))
        });

        // A reaction and a new line together: the reaction must mark the
        // window in place even though the line advances it.
        sender
            .send(
                "@msgid=react-1;+draft/react=👍;+draft/reply=m1;time=2026-12-09T12:00:01.000Z :bob!bob@host TAGMSG #general\r\n\
                 @msgid=m2;time=2026-12-09T12:00:02.000Z :bob!bob@host PRIVMSG #general :still here\r\n"
                    .to_owned(),
            )
            .unwrap();
        let lines = observer.wait_for_lines(&client, id, |lines| {
            lines.iter().any(|line| line.msgid.as_deref() == Some("m2"))
                && lines
                    .iter()
                    .any(|line| line.msgid.as_deref() == Some("m1") && !line.reactions.is_empty())
        });
        let newest = lines
            .iter()
            .find(|line| line.msgid.as_deref() == Some("m2"))
            .unwrap()
            .seq;
        observer.wait_until(|change| {
            change.buffers.iter().any(|buffer| {
                buffer.buffer_id == id
                    && buffer.changed_in_place
                    && buffer.newest_seq == Some(newest)
            })
        });

        client.shutdown();
        drop(sender);
        server_thread.join().unwrap();
    }

    #[test]
    fn a_typing_notice_that_opens_a_buffer_reports_it() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let key = subspace_client_irc::BufferKey {
            network: subspace_client_irc::NetworkId("local".into()),
            target: subspace_client_irc::Target::Query("newbie".into()),
        };
        assert!(
            client
                .inner
                .model
                .lock()
                .unwrap()
                .irc_state
                .buffer(&key)
                .is_none()
        );
        let changed = {
            let mut model = client.inner.model.lock().unwrap();
            super::apply_updates(
                &mut model,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::Typing {
                        buffer: key.clone(),
                        nick: "newbie".into(),
                        state: subspace_client_irc::Typing::Active,
                    }),
                )],
                chrono::Utc::now(),
            )
        };
        assert!(changed.changed);
        assert!(
            changed.buffers.contains_key(&key),
            "a typing notice that opened a buffer must report it"
        );
        client.shutdown();
    }

    #[test]
    fn failed_status_and_own_nick_report_every_buffer() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let network = subspace_client_irc::NetworkId("local".into());
        let channel = subspace_client_irc::BufferKey {
            network: network.clone(),
            target: subspace_client_irc::Target::Channel("#general".into()),
        };
        {
            let mut model = client.inner.model.lock().unwrap();
            super::apply_updates(
                &mut model,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::Joined {
                        buffer: channel.clone(),
                    }),
                )],
                chrono::Utc::now(),
            );
        }
        for event in [
            subspace_client_irc::Event::Status {
                network: network.clone(),
                status: subspace_client_irc::ConnectionStatus::Failed {
                    error: "lost".into(),
                },
            },
            subspace_client_irc::Event::OwnNick {
                network,
                nick: "new-ada".into(),
            },
        ] {
            let changed = {
                let mut model = client.inner.model.lock().unwrap();
                super::apply_updates(
                    &mut model,
                    vec![(Some(generation), subspace_client_irc::Update::Event(event))],
                    chrono::Utc::now(),
                )
            };
            assert!(changed.changed);
            assert!(
                changed.buffers.contains_key(&channel),
                "the event touched a buffer without reporting it"
            );
        }
        client.shutdown();
    }

    #[test]
    fn one_batch_reports_each_buffer_once() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let key = subspace_client_irc::BufferKey {
            network: subspace_client_irc::NetworkId("local".into()),
            target: subspace_client_irc::Target::Channel("#general".into()),
        };
        let line = |id: &str| -> subspace_client_irc::Line {
            serde_json::from_value(serde_json::json!({
                "buffer": {"network": "local", "target": {"Channel": "#general"}},
                "id": id,
                "time": "2026-12-09T10:00:00Z",
                "kind": "Privmsg",
                "from": "bob",
                "account": null,
                "text": id,
                "highlight": false,
                "own": false,
            }))
            .unwrap()
        };
        let changed = {
            let mut model = client.inner.model.lock().unwrap();
            super::apply_updates(
                &mut model,
                vec![
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Joined {
                            buffer: key.clone(),
                        }),
                    ),
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(line(
                            "m1",
                        ))),
                    ),
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(line(
                            "m2",
                        ))),
                    ),
                ],
                chrono::Utc::now(),
            )
        };
        assert_eq!(changed.buffers.len(), 1, "a batch scanned a buffer twice");
        assert!(changed.buffers.contains_key(&key));
        client.shutdown();
    }

    #[test]
    fn typing_is_not_a_snapshot_change() {
        // Both threads are idle, so only this test applies updates: the
        // runtime's asynchronous startup status can never race the check.
        // An idle delivery thread also never takes a recorded change, so an
        // empty backlog proves nothing was recorded.
        let client = ChannelsClient::with_threads(
            |_| {
                std::thread::Builder::new()
                    .name("idle-pump".to_owned())
                    .spawn(|| {})
            },
            |_| {
                std::thread::Builder::new()
                    .name("idle-delivery".to_owned())
                    .spawn(|| {})
            },
        )
        .unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        // Drain the configuration's own change.
        let _ = client.inner.delivery.lock().unwrap().pending.take();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let key = super::convert_buffer_key(IrcBufferKey {
            network_id: "local".to_owned(),
            target: IrcTarget::Server,
        })
        .unwrap();

        super::process_updates(
            &client.inner,
            vec![(
                Some(generation),
                subspace_client_irc::Update::Event(subspace_client_irc::Event::Typing {
                    buffer: key.clone(),
                    nick: "astra".into(),
                    state: subspace_client_irc::Typing::Active,
                }),
            )],
        );
        assert!(
            client
                .inner
                .delivery
                .lock()
                .unwrap()
                .pending
                .take()
                .is_none(),
            "a typing notice notified the observer"
        );

        // A notice that expired before this pass is housekeeping, not state.
        {
            let mut model = client.inner.model.lock().unwrap();
            model.irc_state.apply(
                subspace_client_irc::Event::Typing {
                    buffer: key.clone(),
                    nick: "astra".into(),
                    state: subspace_client_irc::Typing::Active,
                },
                chrono::Utc::now() - chrono::Duration::hours(1),
            );
        }
        let _ = client.inner.delivery.lock().unwrap().pending.take();
        // Drive the same pass the pump would run, without a live pump.
        super::process_updates(&client.inner, Vec::new());
        let expired = client
            .inner
            .model
            .lock()
            .unwrap()
            .irc_state
            .buffer(&key)
            .is_none_or(|buffer| buffer.typing.is_empty());
        assert!(expired, "typing never expired");
        assert!(
            client
                .inner
                .delivery
                .lock()
                .unwrap()
                .pending
                .take()
                .is_none(),
            "a typing expiry notified the observer"
        );
        client.shutdown();
    }

    #[tokio::test]
    async fn wire_fields_reject_separators_and_control_characters() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client
            .configure_networks(vec![config.clone()], vec![])
            .unwrap();

        for key in [
            "",
            "has space",
            "has\ttab",
            "has\r",
            "has\0",
            "has,comma",
            ":colon",
        ] {
            assert!(
                matches!(
                    client.join_channel(
                        "local".to_owned(),
                        "#general".to_owned(),
                        Some(key.to_owned())
                    ),
                    Err(ChannelsError::InvalidKey)
                ),
                "join accepted key {key:?}"
            );
        }
        client
            .join_channel(
                "local".to_owned(),
                "#general".to_owned(),
                Some("secret".to_owned()),
            )
            .unwrap();

        for username in ["has space", "has\ttab", "has\r", ":colon", "has\0"] {
            let mut bad = config.clone();
            bad.username = username.to_owned();
            assert!(
                matches!(
                    client.configure_networks(vec![bad], vec![]),
                    Err(ChannelsError::InvalidUsername)
                ),
                "configuration accepted username {username:?}"
            );
        }
        let mut empty_username = config.clone();
        empty_username.username = String::new();
        client
            .configure_networks(vec![empty_username], vec![])
            .unwrap();

        for realname in ["has\rreturn", "has\nnewline", "has\0", "has\ttab"] {
            let mut bad = config.clone();
            bad.realname = realname.to_owned();
            assert!(
                matches!(
                    client.configure_networks(vec![bad], vec![]),
                    Err(ChannelsError::InvalidRealname)
                ),
                "configuration accepted realname {realname:?}"
            );
        }
        let mut spaced = config.clone();
        spaced.realname = "Ada Lovelace".to_owned();
        client.configure_networks(vec![spaced], vec![]).unwrap();

        for name in [":general", "#gen\teral", "#gen\u{7}eral"] {
            assert!(
                matches!(
                    client.join_channel("local".to_owned(), name.to_owned(), None),
                    Err(ChannelsError::InvalidChannelName)
                ),
                "join accepted channel {name:?}"
            );
        }
        for nick in ["bob\t", "bob\u{7}", ":bob"] {
            assert!(
                matches!(
                    client.open_query("local".to_owned(), nick.to_owned()),
                    Err(ChannelsError::InvalidNickname)
                ),
                "query accepted nick {nick:?}"
            );
        }

        let mut autojoin = config.clone();
        autojoin.channels = vec!["#general secret".to_owned(), "#other".to_owned()];
        client.configure_networks(vec![autojoin], vec![]).unwrap();
        for entry in [
            "#general se cret",
            "#general :bad",
            "#general ke,y",
            "#gen\u{7}eral",
            "#general\0",
        ] {
            let mut bad = config.clone();
            bad.channels = vec![entry.to_owned()];
            assert!(
                matches!(
                    client.configure_networks(vec![bad], vec![]),
                    Err(ChannelsError::InvalidChannelName) | Err(ChannelsError::InvalidKey)
                ),
                "configuration accepted autojoin {entry:?}"
            );
        }

        let server = client
            .snapshot()
            .buffers
            .iter()
            .find(|buffer| buffer.key.target == IrcTarget::Server)
            .map(|buffer| buffer.id)
            .unwrap();
        for text in ["bad\rtext", "bad\0text"] {
            assert!(
                matches!(
                    client.send_message(server, text.to_owned(), None).await,
                    Err(ChannelsError::InvalidText)
                ),
                "send accepted text {text:?}"
            );
        }
        // A CRLF pair is a line break, not a bare carriage return.
        assert!(!matches!(
            client
                .send_message(server, "one\r\ntwo".to_owned(), None)
                .await,
            Err(ChannelsError::InvalidText)
        ));
        client.shutdown();
    }

    #[test]
    fn an_offline_history_answer_cannot_leave_loading() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        client
            .open_query("local".to_owned(), "bob".to_owned())
            .unwrap();
        let target = IrcTarget::Query {
            nick: "bob".to_owned(),
        };
        let id = wait_for_buffer_id(&client, target.clone(), |_| true);

        let sends = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&sends);
        *client.inner.send_hook.lock().unwrap() =
            Some(Arc::new(move |inner: &super::ClientInner| {
                counter.fetch_add(1, Ordering::SeqCst);
                // The old split-lock order left the model free here: hold it
                // until the runtime's immediate answer has been applied.
                let Ok(mut model) = inner.model.try_lock() else {
                    return;
                };
                let deadline = Instant::now() + Duration::from_secs(2);
                loop {
                    let updates = {
                        let Ok(runtime) = inner.runtime.lock() else {
                            return;
                        };
                        let Some(runtime) = runtime.as_ref() else {
                            return;
                        };
                        runtime.drain_updates_with_generation()
                    };
                    if !updates.is_empty() {
                        super::apply_updates(&mut model, updates, chrono::Utc::now());
                        return;
                    }
                    if Instant::now() >= deadline {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            }));

        let history = |client: &ChannelsClient| {
            client
                .snapshot()
                .buffers
                .into_iter()
                .find(|buffer| buffer.id == id)
                .map(|buffer| buffer.history_state)
        };
        client.load_history(id, 50).unwrap();
        let deadline = Instant::now() + WAIT;
        while history(&client) != Some(super::IrcHistoryState::Idle) {
            assert!(
                Instant::now() < deadline,
                "history stayed Loading: {:?}",
                history(&client)
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        client.load_history(id, 50).unwrap();
        let deadline = Instant::now() + WAIT;
        while history(&client) != Some(super::IrcHistoryState::Idle) {
            assert!(
                Instant::now() < deadline,
                "the second request stayed Loading"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(
            sends.load(Ordering::SeqCst),
            2,
            "the second request was not sent"
        );
        client.shutdown();
    }

    #[test]
    fn a_line_during_mark_read_stays_unread() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        client
            .open_query("local".to_owned(), "bob".to_owned())
            .unwrap();
        let target = IrcTarget::Query {
            nick: "bob".to_owned(),
        };
        let id = wait_for_buffer_id(&client, target.clone(), |_| true);
        let key = super::convert_buffer_key(IrcBufferKey {
            network_id: "local".to_owned(),
            target,
        })
        .unwrap();
        let generation = client
            .inner
            .model
            .lock()
            .unwrap()
            .configs
            .values()
            .next()
            .unwrap()
            .generation;
        let line = |msgid: &str, time: &str| -> subspace_client_irc::Line {
            serde_json::from_value(serde_json::json!({
                "buffer": {"network": "local", "target": {"Query": "bob"}},
                "id": msgid,
                "time": time,
                "kind": "Privmsg",
                "from": "bob",
                "account": null,
                "text": msgid,
                "highlight": false,
                "own": false,
            }))
            .unwrap()
        };
        super::process_updates(
            &client.inner,
            vec![(
                Some(generation),
                subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(line(
                    "m0",
                    "2026-12-09T10:00:00.000Z",
                ))),
            )],
        );

        // The old split-lock order left the model free while the send ran:
        // a newer line could be applied before the read state was recorded.
        let injected = line("m1", "2026-12-09T10:00:01.000Z");
        *client.inner.send_hook.lock().unwrap() =
            Some(Arc::new(move |inner: &super::ClientInner| {
                let Ok(mut model) = inner.model.try_lock() else {
                    return;
                };
                super::apply_updates(
                    &mut model,
                    vec![(
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(
                            injected.clone(),
                        )),
                    )],
                    chrono::Utc::now(),
                );
            }));

        client.mark_read(id).unwrap();
        {
            let model = client.inner.model.lock().unwrap();
            let held = model.irc_state.buffer(&key).unwrap();
            assert_eq!(
                model.read_markers.get(&key).copied(),
                held.entries.back().map(|entry| entry.line.time),
                "the marker must cover the line held when the send happened"
            );
        }

        // The newer line could not arrive while the model was held; once it
        // does, it must stay unread.
        super::process_updates(
            &client.inner,
            vec![(
                Some(generation),
                subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(line(
                    "m1",
                    "2026-12-09T10:00:01.000Z",
                ))),
            )],
        );
        let deadline = Instant::now() + WAIT;
        loop {
            let unread = client
                .snapshot()
                .buffers
                .into_iter()
                .find(|buffer| buffer.id == id)
                .map(|buffer| buffer.unread_count);
            if unread == Some(1) {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "a line after mark_read was marked read: {unread:?}"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        client.shutdown();
    }

    #[test]
    fn a_stopped_client_refuses_commands() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client
            .configure_networks(vec![config.clone()], vec![])
            .unwrap();
        let server = client
            .snapshot()
            .buffers
            .into_iter()
            .find(|buffer| buffer.key.target == IrcTarget::Server)
            .map(|buffer| buffer.id)
            .unwrap();
        let before = client.snapshot();

        // Stop the client without retiring the runtime, so only the stop
        // checks can refuse these commands.
        client.inner.stop.store(true, Ordering::SeqCst);
        assert!(matches!(
            client.react(server, "m1".to_owned(), "👍".to_owned()),
            Err(ChannelsError::RuntimeStopped)
        ));
        assert!(matches!(
            client.configure_networks(vec![config], vec![]),
            Err(ChannelsError::RuntimeStopped)
        ));
        assert_eq!(client.snapshot(), before);

        client.set_observer(Some(Box::new(SharedObserver(
            Arc::new(TestObserver::new()),
        ))));
        assert!(
            client.inner.delivery.lock().unwrap().observer.is_none(),
            "a stopped client installed an observer"
        );
        client.shutdown();
    }

    #[test]
    fn ffi_names_and_reasons_with_separators_are_rejected() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client
            .configure_networks(vec![config.clone()], vec![])
            .unwrap();

        for name in [
            "#bad name",
            "#bad,name",
            "#bad\rname",
            "#bad\nname",
            "#bad\0name",
        ] {
            assert!(
                matches!(
                    client.join_channel("local".to_owned(), name.to_owned(), None),
                    Err(ChannelsError::InvalidChannelName)
                ),
                "join accepted {name:?}"
            );
        }
        for entry in [
            "#bad,name",
            "#bad\rname",
            "#bad\nname",
            "#bad\0name",
            ":bad",
        ] {
            let mut bad = config.clone();
            bad.channels = vec![entry.to_owned()];
            assert!(
                matches!(
                    client.configure_networks(vec![bad], vec![]),
                    Err(ChannelsError::InvalidChannelName)
                ),
                "configuration accepted {entry:?}"
            );
        }
        for nick in [
            "bad nick",
            "bad,nick",
            "bad\rnick",
            "bad\nnick",
            "bad\0nick",
        ] {
            assert!(
                matches!(
                    client.open_query("local".to_owned(), nick.to_owned()),
                    Err(ChannelsError::InvalidNickname)
                ),
                "query accepted {nick:?}"
            );
            let mut bad = config.clone();
            bad.nickname = nick.to_owned();
            assert!(
                matches!(
                    client.configure_networks(vec![bad], vec![]),
                    Err(ChannelsError::InvalidNickname)
                ),
                "configuration accepted {nick:?}"
            );
            let mut bad_alt = config.clone();
            bad_alt.alt_nicks = vec![nick.to_owned()];
            assert!(
                matches!(
                    client.configure_networks(vec![bad_alt], vec![]),
                    Err(ChannelsError::InvalidNickname)
                ),
                "configuration accepted alternate {nick:?}"
            );
        }
        assert!(matches!(
            client.open_query("local".to_owned(), "#general".to_owned()),
            Err(ChannelsError::InvalidNickname)
        ));
        assert!(matches!(
            client.disconnect_network("local".to_owned(), "bye\r\nthere".to_owned()),
            Err(ChannelsError::InvalidReason)
        ));
        assert!(matches!(
            client.disconnect_network("local".to_owned(), "bye\0".to_owned()),
            Err(ChannelsError::InvalidReason)
        ));
        client
            .disconnect_network("local".to_owned(), "bye for now".to_owned())
            .unwrap();
        client.shutdown();
    }

    #[test]
    fn plain_text_irc_is_allowed_only_on_loopback_hosts() {
        let client = ChannelsClient::new().unwrap();
        let mut remote = local_network_config(6667);
        remote.host = "irc.example.com".to_owned();
        remote.tls = false;
        remote.auto_connect = false;
        assert!(matches!(
            client.configure_networks(vec![remote], vec![]),
            Err(ChannelsError::PlainTextRequiresLoopback)
        ));

        for host in ["127.0.0.1", "::1", "[::1]", "localhost"] {
            let mut loopback = local_network_config(1);
            loopback.host = host.to_owned();
            loopback.tls = false;
            loopback.auto_connect = false;
            client
                .configure_networks(vec![loopback], vec![])
                .unwrap_or_else(|error| panic!("{host}: {error:?}"));
        }
        let mut doubled = local_network_config(1);
        doubled.host = "[[::1]]".to_owned();
        doubled.tls = false;
        doubled.auto_connect = false;
        assert!(
            matches!(
                client.configure_networks(vec![doubled], vec![]),
                Err(ChannelsError::PlainTextRequiresLoopback)
            ),
            "only one bracket pair marks an IPv6 literal"
        );
        client.shutdown();
    }

    #[test]
    fn fingerprint_without_tls_is_rejected() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.tls = false;
        config.ca_fingerprint = Some("00".repeat(32));
        assert!(matches!(
            client.configure_networks(vec![config], vec![]),
            Err(ChannelsError::CaFingerprintRequiresTls)
        ));
    }

    #[test]
    fn tls_networks_use_the_verified_direct_route() {
        use subspace_client_route::{PrivateCa, Route};

        let mut config = local_network_config(6697);
        assert_eq!(
            super::convert_network_config(config.clone(), &Default::default())
                .unwrap()
                .route,
            Route::Direct,
            "plain text has no TLS trust to evaluate"
        );
        config.tls = true;
        assert_eq!(
            super::convert_network_config(config.clone(), &Default::default())
                .unwrap()
                .route,
            Route::DirectVerified { ca: None },
            "system trust is evaluated offline"
        );
        let pin = "AB".repeat(32);
        config.ca_fingerprint = Some(pin.clone());
        assert_eq!(
            super::convert_network_config(config, &Default::default())
                .unwrap()
                .route,
            Route::DirectVerified {
                ca: Some(PrivateCa::from_fingerprint(&pin).unwrap())
            }
        );
    }

    #[test]
    fn embedded_network_path_is_rejected() {
        let client = ChannelsClient::new().unwrap();
        let err = client
            .configure_networks(
                vec![IrcNetworkConfig {
                    id: "fleet".to_owned(),
                    name: "Fleet".to_owned(),
                    host: "irc.example.com".to_owned(),
                    port: 6697,
                    tls: true,
                    nickname: "ada".to_owned(),
                    alt_nicks: vec![],
                    username: "ada".to_owned(),
                    realname: "Ada".to_owned(),
                    sasl: false,
                    channels: vec!["#general".to_owned()],
                    auto_connect: false,
                    highlights: vec![],
                    ca_fingerprint: None,
                    path: NetworkPath::Embedded {
                        socks_host: "127.0.0.1".to_owned(),
                        socks_port: 1080,
                    },
                }],
                vec![],
            )
            .unwrap_err();
        assert!(matches!(err, ChannelsError::UnsupportedNetworkPath));
        client.shutdown();
    }

    #[tokio::test]
    async fn connects_joins_receives_formatted_message_and_reaction_and_sends() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();

        let (sent_tx, sent_rx) = mpsc::channel::<String>();
        let server_thread = std::thread::spawn(move || {
            let (mut write_half, _) = listener.accept().unwrap();
            let read_half = write_half.try_clone().unwrap();
            let mut reader = BufReader::new(read_half);
            let mut line = String::new();
            let mut welcomed = false;
            let mut joined = false;
            loop {
                line.clear();
                let n = reader.read_line(&mut line).unwrap();
                if n == 0 {
                    break;
                }
                let trimmed = line.trim_end_matches(['\r', '\n']).to_owned();
                let _ = sent_tx.send(trimmed.clone());

                if trimmed == "CAP LS 302" {
                    write_half
                        .write_all(b":irc.test CAP * LS :message-tags echo-message\r\n")
                        .unwrap();
                } else if trimmed.starts_with("CAP REQ ") {
                    let req = trimmed.strip_prefix("CAP REQ :").unwrap_or("");
                    write_half
                        .write_all(format!(":irc.test CAP * ACK :{req}\r\n").as_bytes())
                        .unwrap();
                } else if trimmed == "CAP END" && !welcomed {
                    welcomed = true;
                    write_half
                        .write_all(
                            b":irc.test 001 ada :Welcome to irc.test\r\n:irc.test 376 ada :End of MOTD\r\n",
                        )
                        .unwrap();
                } else if trimmed.starts_with("JOIN #general") && !joined {
                    joined = true;
                    write_half
                        .write_all(
                            concat!(
                                ":ada!ada@host JOIN #general\r\n",
                                ":irc.test 353 ada = #general :ada @bob\r\n",
                                ":irc.test 366 ada #general :End of /NAMES list.\r\n",
                                "@msgid=msg-1;time=2026-12-09T12:00:00.000Z :bob!bob@host PRIVMSG #general :Hello @ada \x02bold\x02 \x0304red\x03 https://example.com\r\n",
                                "@msgid=react-1;+draft/react=👍;+draft/reply=msg-1;time=2026-12-09T12:00:01.000Z :bob!bob@host TAGMSG #general\r\n",
                                "@msgid=dm-1 :bob!bob@host PRIVMSG ada :hello privately\r\n",
                            )
                            .as_bytes(),
                        )
                        .unwrap();
                } else if trimmed.starts_with("PRIVMSG #general :") {
                    break;
                }
            }
        });

        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));

        client
            .configure_networks(
                vec![IrcNetworkConfig {
                    id: "local".to_owned(),
                    name: "Local".to_owned(),
                    host: "127.0.0.1".to_owned(),
                    port,
                    tls: false,
                    nickname: "ada".to_owned(),
                    alt_nicks: vec![],
                    username: "ada".to_owned(),
                    realname: "Ada".to_owned(),
                    sasl: false,
                    channels: vec![],
                    auto_connect: true,
                    highlights: vec![],
                    ca_fingerprint: None,
                    path: NetworkPath::ExistingNetwork,
                }],
                vec![],
            )
            .unwrap();

        observer.wait_for_snapshot(&client, |snap| {
            snap.networks.iter().any(|net| {
                net.id == "local"
                    && matches!(net.status, IrcConnectionStatus::Connected { ref nick } if nick == "ada")
            })
        });

        client
            .join_channel("local".to_owned(), "#general".to_owned(), None)
            .unwrap();

        let query = IrcBufferKey {
            network_id: "local".to_owned(),
            target: IrcTarget::Query {
                nick: "bob".to_owned(),
            },
        };
        let channel_key = IrcBufferKey {
            network_id: "local".to_owned(),
            target: IrcTarget::Channel {
                name: "#general".to_owned(),
            },
        };
        observer.wait_for_snapshot(&client, |snap| {
            snap.buffers.iter().any(|buffer| buffer.key == query)
        });
        let query = wait_for_buffer_id(&client, query.target.clone(), |_| true);
        let outcome = client
            .send_message(query, "private reply".to_owned(), Some("dm-1".to_owned()))
            .await
            .unwrap();
        assert_eq!(
            format!("{outcome:?}"),
            "Sent",
            "an accepted send must report its correlated write outcome"
        );

        let channel = wait_for_buffer_id(&client, channel_key.target.clone(), |buffer| {
            buffer.newest_seq.is_some_and(|seq| seq >= 2)
        });
        observer.wait_for_lines(&client, channel, |lines| {
            lines
                .iter()
                .any(|line| line.msgid.as_deref() == Some("msg-1") && !line.reactions.is_empty())
        });
        let snap = observer.wait_for_snapshot(&client, |snap| {
            snap.buffers.iter().any(|buf| {
                buf.key == channel_key && buf.unread_count == 1 && buf.mention_count == 1
            })
        });

        let buffer = snap
            .buffers
            .iter()
            .find(|buf| buf.key == channel_key)
            .unwrap();
        assert_eq!(buffer.id, channel);
        assert!(buffer.joined);
        assert!(buffer.newest_seq.is_some_and(|seq| seq >= 2));

        let window = client.lines(channel, IrcLineAnchor::Newest, 50).unwrap();
        let line = window
            .iter()
            .find(|l| l.msgid.as_deref() == Some("msg-1"))
            .unwrap();
        assert_eq!(line.from.as_deref(), Some("bob"));
        assert!(line.highlight);
        assert!(line.unread);
        assert_eq!(line.plain_text, "Hello @ada bold red https://example.com");
        assert!(line.runs.iter().any(|r| {
            r.text == "@ada"
                && matches!(r.reference, Some(IrcReference::Nick { ref nick }) if nick == "ada")
        }));
        assert!(line.runs.iter().any(|r| r.text == "bold" && r.bold));
        assert!(
            line.runs
                .iter()
                .any(|r| r.text == "red" && r.colour == Some(IrcColour::Red))
        );
        assert!(line.runs.iter().any(|r| {
            r.text == "https://example.com" && r.link_url.as_deref() == Some("https://example.com")
        }));
        assert_eq!(line.reactions.len(), 1);
        assert_eq!(line.reactions[0].reaction, "👍");
        assert_eq!(line.reactions[0].count, 1);

        let older = client
            .lines(channel, IrcLineAnchor::Before { seq: line.seq }, 50)
            .unwrap();
        assert!(!older.is_empty());
        assert!(older.iter().all(|held| held.seq < line.seq));
        let newer = client
            .lines(channel, IrcLineAnchor::After { seq: line.seq }, 50)
            .unwrap();
        assert!(newer.iter().all(|held| held.seq > line.seq));
        assert!(
            client
                .lines(channel, IrcLineAnchor::Newest, 0)
                .unwrap()
                .is_empty()
        );
        assert!(matches!(
            client.lines(u64::MAX, IrcLineAnchor::Newest, 10),
            Err(ChannelsError::BufferNotFound)
        ));
        assert!(
            matches!(
                client.lines(u64::MAX, IrcLineAnchor::Newest, 0),
                Err(ChannelsError::BufferNotFound)
            ),
            "a zero limit must still check the buffer"
        );

        client
            .send_message(channel, "hi bob".to_owned(), None)
            .await
            .unwrap();

        let mut saw_privmsg = false;
        let mut saw_reply = false;
        while let Ok(cmd) = sent_rx.recv_timeout(WAIT) {
            if cmd.contains("+draft/reply=dm-1") && cmd.contains("PRIVMSG bob :private reply") {
                saw_reply = true;
            }
            if cmd == "PRIVMSG #general :hi bob" {
                saw_privmsg = true;
                break;
            }
        }
        assert!(saw_privmsg);
        assert!(saw_reply);

        client.shutdown();
        server_thread.join().unwrap();
    }

    #[test]
    fn composer_text_is_literal_unless_it_names_a_command() {
        let literal = |text: &str| Ok((text.to_owned(), false));
        assert_eq!(
            super::outgoing_text("/api/v1/me is returning 500".into()).map_err(|e| e.to_string()),
            literal("/api/v1/me is returning 500")
        );
        assert_eq!(
            super::outgoing_text("// TODO".into()).map_err(|e| e.to_string()),
            literal("// TODO")
        );
        assert_eq!(
            super::outgoing_text("/me waves".into()).map_err(|e| e.to_string()),
            Ok(("waves".to_owned(), true))
        );
        assert!(matches!(
            super::outgoing_text("/join #ops".into()),
            Err(ChannelsError::UnsupportedCommand)
        ));
    }

    /// A server without `draft/multiline` or `echo-message` that joins
    /// `#general` and reports every line it reads.
    fn spawn_channel_server() -> (u16, mpsc::Receiver<String>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (lines_tx, lines_rx) = mpsc::channel::<String>();
        let handle = std::thread::spawn(move || {
            let (mut write_half, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(write_half.try_clone().unwrap());
            let mut line = String::new();
            let mut welcomed = false;
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
                let trimmed = line.trim_end_matches(['\r', '\n']).to_owned();
                if trimmed == "CAP LS 302" {
                    let _ = write_half.write_all(b":irc.test CAP * LS :message-tags\r\n");
                } else if trimmed.starts_with("CAP REQ ") {
                    let req = trimmed.strip_prefix("CAP REQ :").unwrap_or("");
                    let _ =
                        write_half.write_all(format!(":irc.test CAP * ACK :{req}\r\n").as_bytes());
                } else if trimmed == "CAP END" && !welcomed {
                    welcomed = true;
                    let _ = write_half.write_all(
                        b":irc.test 001 ada :Welcome to irc.test\r\n:irc.test 376 ada :End of MOTD\r\n",
                    );
                } else if trimmed.starts_with("JOIN #general") {
                    let _ = write_half.write_all(
                        concat!(
                            ":ada!ada@host JOIN #general\r\n",
                            ":irc.test 353 ada = #general :ada bob\r\n",
                            ":irc.test 366 ada #general :End of /NAMES list.\r\n",
                        )
                        .as_bytes(),
                    );
                }
                let _ = lines_tx.send(trimmed);
            }
        });
        (port, lines_rx, handle)
    }

    fn connect_to_general(port: u16) -> (Arc<ChannelsClient>, Arc<TestObserver>) {
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));
        let mut config = local_network_config(port);
        config.channels = vec!["#general".to_owned()];
        client.configure_networks(vec![config], vec![]).unwrap();
        observer.wait_for_snapshot(&client, |snap| {
            snap.buffers
                .iter()
                .any(|buffer| buffer.key == general() && buffer.joined)
        });
        (client, observer)
    }

    fn general() -> IrcBufferKey {
        IrcBufferKey {
            network_id: "local".to_owned(),
            target: IrcTarget::Channel {
                name: "#general".to_owned(),
            },
        }
    }

    fn privmsgs(lines: &mpsc::Receiver<String>, count: usize) -> Vec<String> {
        let mut found = Vec::new();
        while found.len() < count {
            let line = lines.recv_timeout(WAIT).expect("more PRIVMSG lines");
            if line.starts_with("PRIVMSG ") {
                found.push(line);
            }
        }
        found
    }

    #[tokio::test]
    async fn plain_text_is_sent_literally_and_split_without_multiline() {
        let (port, lines, server) = spawn_channel_server();
        let (client, _observer) = connect_to_general(port);
        let channel = wait_for_buffer_id(&client, general().target, |_| true);
        let send = |text: &str| client.send_message(channel, text.to_owned(), None);

        assert_eq!(
            send("/api/v1/me is returning 500").await.unwrap(),
            super::IrcSendOutcome::Sent
        );
        assert_eq!(
            privmsgs(&lines, 1),
            ["PRIVMSG #general :/api/v1/me is returning 500"]
        );
        assert_eq!(send("// TODO").await.unwrap(), super::IrcSendOutcome::Sent);
        assert_eq!(privmsgs(&lines, 1), ["PRIVMSG #general :// TODO"]);

        let long = "word ".repeat(200);
        assert_eq!(
            send(long.trim_end()).await.unwrap(),
            super::IrcSendOutcome::Sent
        );
        let split = privmsgs(&lines, 2);
        assert!(
            split
                .iter()
                .all(|line| line.starts_with("PRIVMSG #general :word"))
        );

        assert_eq!(
            send("/me waves").await.unwrap(),
            super::IrcSendOutcome::Sent
        );
        let action = loop {
            let line = privmsgs(&lines, 1).remove(0);
            if !line.starts_with("PRIVMSG #general :word") {
                break line;
            }
        };
        assert_eq!(action, "PRIVMSG #general :\u{1}ACTION waves\u{1}");

        assert!(matches!(
            send("/join #ops").await,
            Err(ChannelsError::UnsupportedCommand)
        ));

        client.shutdown();
        server.join().unwrap();
    }

    #[tokio::test]
    async fn the_server_buffer_is_refused_before_the_runtime() {
        let (port, _lines, server) = spawn_channel_server();
        let (client, _observer) = connect_to_general(port);
        let server_buffer = wait_for_buffer_id(&client, IrcTarget::Server, |_| true);
        assert!(matches!(
            client
                .send_message(server_buffer, "hello".to_owned(), None)
                .await,
            Err(ChannelsError::BufferNotJoined)
        ));
        client.shutdown();
        server.join().unwrap();
    }

    fn spawn_handshake_server() -> (u16, mpsc::Receiver<()>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (eof_tx, eof_rx) = mpsc::channel::<()>();

        let handle = std::thread::spawn(move || {
            let (mut write_half, _) = listener.accept().unwrap();
            let read_half = write_half.try_clone().unwrap();
            let mut reader = BufReader::new(read_half);
            let mut line = String::new();
            let mut welcomed = false;
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = eof_tx.send(());
                        break;
                    }
                    Ok(_) => {}
                }
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if trimmed == "CAP LS 302" {
                    let _ = write_half.write_all(b":irc.test CAP * LS :message-tags\r\n");
                } else if trimmed.starts_with("CAP REQ ") {
                    let req = trimmed.strip_prefix("CAP REQ :").unwrap_or("");
                    let _ =
                        write_half.write_all(format!(":irc.test CAP * ACK :{req}\r\n").as_bytes());
                } else if trimmed == "CAP END" && !welcomed {
                    welcomed = true;
                    let _ = write_half.write_all(
                        b":irc.test 001 ada :Welcome to irc.test\r\n:irc.test 376 ada :End of MOTD\r\n",
                    );
                }
            }
        });

        (port, eof_rx, handle)
    }

    fn spawn_sending_server() -> (u16, mpsc::Sender<String>, std::thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (lines_tx, lines_rx) = mpsc::channel::<String>();

        let handle = std::thread::spawn(move || {
            let (mut write_half, _) = listener.accept().unwrap();
            let read_half = write_half.try_clone().unwrap();
            let mut reader = BufReader::new(read_half);
            let mut line = String::new();
            let mut welcomed = false;
            let mut joined = false;
            while !joined {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => return,
                    Ok(_) => {}
                }
                let trimmed = line.trim_end_matches(['\r', '\n']).to_owned();
                if trimmed == "CAP LS 302" {
                    let _ = write_half.write_all(b":irc.test CAP * LS :message-tags\r\n");
                } else if trimmed.starts_with("CAP REQ ") {
                    let req = trimmed.strip_prefix("CAP REQ :").unwrap_or("");
                    let _ =
                        write_half.write_all(format!(":irc.test CAP * ACK :{req}\r\n").as_bytes());
                } else if trimmed == "CAP END" && !welcomed {
                    welcomed = true;
                    let _ = write_half.write_all(
                        b":irc.test 001 ada :Welcome to irc.test\r\n:irc.test 376 ada :End of MOTD\r\n",
                    );
                } else if let Some(command) = trimmed.strip_prefix("JOIN ") {
                    let channel = command.split(' ').next().unwrap_or(command);
                    joined = true;
                    let _ = write_half.write_all(
                        format!(
                            ":ada!ada@host JOIN {channel}\r\n\
                             :irc.test 353 ada = {channel} :ada @bob\r\n\
                             :irc.test 366 ada {channel} :End of /NAMES list.\r\n"
                        )
                        .as_bytes(),
                    );
                }
            }
            while let Ok(line) = lines_rx.recv() {
                if write_half.write_all(line.as_bytes()).is_err() {
                    break;
                }
            }
        });

        (port, lines_tx, handle)
    }

    fn chat_line(n: i64) -> String {
        format!(
            "@msgid=m{n};time=2026-12-09T12:00:{n:02}.000Z :bob!bob@host PRIVMSG #general :line {n}\r\n"
        )
    }

    fn local_network_config(port: u16) -> IrcNetworkConfig {
        IrcNetworkConfig {
            id: "local".to_owned(),
            name: "Local".to_owned(),
            host: "127.0.0.1".to_owned(),
            port,
            tls: false,
            nickname: "ada".to_owned(),
            alt_nicks: vec![],
            username: "ada".to_owned(),
            realname: "Ada".to_owned(),
            sasl: false,
            channels: vec![],
            auto_connect: true,
            highlights: vec![],
            ca_fingerprint: None,
            path: NetworkPath::ExistingNetwork,
        }
    }

    #[test]
    fn dropping_client_without_shutdown_closes_irc_socket() {
        let (port, eof_rx, server_thread) = spawn_handshake_server();
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));
        client
            .configure_networks(vec![local_network_config(port)], vec![])
            .unwrap();

        observer.wait_for_snapshot(&client, |snap| {
            snap.networks.iter().any(|net| {
                net.id == "local"
                    && matches!(net.status, IrcConnectionStatus::Connected { ref nick } if nick == "ada")
            })
        });

        drop(client);

        eof_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("server should observe socket EOF when ChannelsClient is dropped");
        server_thread.join().unwrap();
    }

    #[tokio::test]
    async fn shutdown_from_on_change_on_delivery_thread_stops_without_deadlock() {
        struct ShutdownOnConnectObserver {
            client: Weak<ChannelsClient>,
            done_tx: mpsc::Sender<Option<String>>,
            triggered: Mutex<bool>,
        }

        impl ChannelsObserver for ShutdownOnConnectObserver {
            fn on_change(&self, _change: super::ChannelsChange) {
                let Some(client) = self.client.upgrade() else {
                    return;
                };
                let connected = client.snapshot().networks.iter().any(|net| {
                    net.id == "local" && matches!(net.status, IrcConnectionStatus::Connected { .. })
                });
                if !connected {
                    return;
                }
                let Ok(mut triggered) = self.triggered.lock() else {
                    return;
                };
                if *triggered {
                    return;
                }
                *triggered = true;
                drop(triggered);

                let thread_name = std::thread::current().name().map(str::to_owned);
                client.shutdown();
                let _ = self.done_tx.send(thread_name);
            }
        }

        let (port, eof_rx, server_thread) = spawn_handshake_server();
        let client = ChannelsClient::new().unwrap();
        let (done_tx, done_rx) = mpsc::channel();
        client.set_observer(Some(Box::new(ShutdownOnConnectObserver {
            client: Arc::downgrade(&client),
            done_tx,
            triggered: Mutex::new(false),
        })));
        client
            .configure_networks(vec![local_network_config(port)], vec![])
            .unwrap();

        let thread_name = done_rx
            .recv_timeout(WAIT)
            .expect("observer should invoke shutdown on connect");
        assert_eq!(
            thread_name.as_deref(),
            Some("subspace-mobile-channels-delivery")
        );

        eof_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("server should observe socket EOF after shutdown from on_change");

        let err = client
            .send_message(1, "ping".to_owned(), None)
            .await
            .unwrap_err();
        assert!(matches!(err, ChannelsError::RuntimeStopped));

        server_thread.join().unwrap();
    }

    #[test]
    fn sasl_without_tls_is_rejected_without_connecting() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();

        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(port);
        config.tls = false;
        config.sasl = true;

        let err = client.configure_networks(vec![config], vec![]).unwrap_err();
        assert!(matches!(err, ChannelsError::SaslRequiresTls));
        assert!(listener.accept().is_err());
        client.shutdown();
    }

    fn spawn_tls_handshake_server(
        subject_alt_names: Vec<String>,
    ) -> (u16, String, std::thread::JoinHandle<()>) {
        spawn_tls_server(subject_alt_names, true)
    }

    fn spawn_tls_server(
        subject_alt_names: Vec<String>,
        send_root: bool,
    ) -> (u16, String, std::thread::JoinHandle<()>) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as TokioBufReader};

        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let issuer = rcgen::Issuer::from_params(&ca_params, &ca_key);
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let leaf = rcgen::CertificateParams::new(subject_alt_names)
            .unwrap()
            .signed_by(&leaf_key, &issuer)
            .unwrap();
        let key_der = rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into());
        let fingerprint: String = sha2::Sha256::digest(ca.der().as_ref())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();

        let chain = match send_root {
            true => vec![leaf.der().clone(), ca.der().clone()],
            false => vec![leaf.der().clone()],
        };
        let server_config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(chain, key_der)
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_config));

        let std_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = std_listener.local_addr().unwrap().port();
        std_listener.set_nonblocking(true).unwrap();

        let handle = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(tls_stream) = acceptor.accept(stream).await else {
                    return;
                };
                let (read_half, mut write_half) = tokio::io::split(tls_stream);
                let mut reader = TokioBufReader::new(read_half);
                let mut line = String::new();
                let mut welcomed = false;
                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let trimmed = line.trim_end_matches(['\r', '\n']);
                    if trimmed == "CAP LS 302" {
                        let _ = write_half
                            .write_all(b":irc.test CAP * LS :message-tags\r\n")
                            .await;
                    } else if trimmed.starts_with("CAP REQ ") {
                        let req = trimmed
                            .strip_prefix("CAP REQ ")
                            .unwrap_or("")
                            .trim_start_matches(':');
                        let _ = write_half
                            .write_all(format!(":irc.test CAP * ACK :{req}\r\n").as_bytes())
                            .await;
                    } else if trimmed == "CAP END" && !welcomed {
                        welcomed = true;
                        let _ = write_half
                            .write_all(
                                b":irc.test 001 ada :Welcome to irc.test\r\n:irc.test 376 ada :End of MOTD\r\n",
                            )
                            .await;
                    }
                }
            });
        });

        (port, fingerprint, handle)
    }

    #[test]
    fn invalid_ca_fingerprint_is_rejected() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(6697);
        config.tls = true;
        config.ca_fingerprint = Some("not-a-sha256-hex".to_owned());

        let err = client.configure_networks(vec![config], vec![]).unwrap_err();
        assert!(matches!(err, ChannelsError::InvalidCaFingerprint));
        client.shutdown();
    }

    #[test]
    fn pinned_ca_root_accepts_matching_tls_server() {
        let (port, fingerprint, server_thread) =
            spawn_tls_handshake_server(vec!["127.0.0.1".to_owned()]);
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));

        let mut config = local_network_config(port);
        config.tls = true;
        config.ca_fingerprint = Some(fingerprint);
        client.configure_networks(vec![config], vec![]).unwrap();

        observer.wait_for_snapshot(&client, |snap| {
            snap.networks.iter().any(|net| {
                net.id == "local"
                    && matches!(net.status, IrcConnectionStatus::Connected { ref nick } if nick == "ada")
            })
        });

        client.shutdown();
        server_thread.join().unwrap();
    }

    /// The connection error after a pinned TLS handshake fails.
    fn pinned_failure(port: u16, fingerprint: String) -> String {
        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));

        let mut config = local_network_config(port);
        config.tls = true;
        config.ca_fingerprint = Some(fingerprint);
        client.configure_networks(vec![config], vec![]).unwrap();

        let snap = observer.wait_for_snapshot(&client, |snap| {
            snap.networks.iter().any(|net| {
                net.id == "local"
                    && matches!(
                        net.status,
                        IrcConnectionStatus::Reconnecting { .. }
                            | IrcConnectionStatus::Failed { .. }
                    )
            })
        });
        client.shutdown();
        match &snap.networks[0].status {
            IrcConnectionStatus::Reconnecting { error, .. }
            | IrcConnectionStatus::Failed { error } => error.clone(),
            other => panic!("not a failure: {other:?}"),
        }
    }

    #[test]
    fn pinned_ca_root_rejects_different_root() {
        let (port, _actual_fingerprint, server_thread) =
            spawn_tls_handshake_server(vec!["127.0.0.1".to_owned()]);
        let error = pinned_failure(port, "0".repeat(64));
        assert!(error.contains("different root certificate"), "{error}");
        server_thread.join().unwrap();
    }

    #[test]
    fn pinned_ca_root_rejects_a_chain_without_its_root() {
        let (port, fingerprint, server_thread) =
            spawn_tls_server(vec!["127.0.0.1".to_owned()], false);
        let error = pinned_failure(port, fingerprint);
        assert!(error.contains("did not send a self-signed root"), "{error}");
        server_thread.join().unwrap();
    }

    #[test]
    fn pinned_ca_root_rejects_wrong_host() {
        let (port, fingerprint, server_thread) =
            spawn_tls_handshake_server(vec!["wrong.example.com".to_owned()]);
        let error = pinned_failure(port, fingerprint);
        assert!(!error.contains("root certificate"), "{error}");
        server_thread.join().unwrap();
    }

    #[test]
    fn sasl_failure_echoing_password_is_normalised_in_snapshot() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader as TokioBufReader};

        let ca_key = rcgen::KeyPair::generate().unwrap();
        let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
        ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
        let ca = ca_params.self_signed(&ca_key).unwrap();
        let issuer = rcgen::Issuer::from_params(&ca_params, &ca_key);
        let leaf_key = rcgen::KeyPair::generate().unwrap();
        let leaf = rcgen::CertificateParams::new(vec!["127.0.0.1".to_owned()])
            .unwrap()
            .signed_by(&leaf_key, &issuer)
            .unwrap();
        let key_der = rustls::pki_types::PrivateKeyDer::Pkcs8(leaf_key.serialize_der().into());
        let fingerprint: String = sha2::Sha256::digest(ca.der().as_ref())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();

        let server_config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![leaf.der().clone(), ca.der().clone()], key_der)
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(server_config));

        let std_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = std_listener.local_addr().unwrap().port();
        std_listener.set_nonblocking(true).unwrap();

        let server_thread = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let listener = tokio::net::TcpListener::from_std(std_listener).unwrap();
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(tls_stream) = acceptor.accept(stream).await else {
                    return;
                };
                let (read_half, mut write_half) = tokio::io::split(tls_stream);
                let mut reader = TokioBufReader::new(read_half);
                let mut line = String::new();
                let mut authed = false;
                loop {
                    line.clear();
                    match reader.read_line(&mut line).await {
                        Ok(0) | Err(_) => break,
                        Ok(_) => {}
                    }
                    let trimmed = line.trim_end_matches(['\r', '\n']);
                    if trimmed == "CAP LS 302" {
                        let _ = write_half
                            .write_all(b":irc.test CAP * LS :sasl=PLAIN\r\n")
                            .await;
                    } else if trimmed.starts_with("CAP REQ ") {
                        let req = trimmed
                            .strip_prefix("CAP REQ ")
                            .unwrap_or("")
                            .trim_start_matches(':');
                        let _ = write_half
                            .write_all(format!(":irc.test CAP * ACK :{req}\r\n").as_bytes())
                            .await;
                    } else if trimmed == "AUTHENTICATE PLAIN" {
                        let _ = write_half.write_all(b"AUTHENTICATE +\r\n").await;
                    } else if trimmed.starts_with("AUTHENTICATE ") && !authed {
                        authed = true;
                        let _ = write_half
                            .write_all(
                                b":irc.test 904 ada :Authentication failed for super-secret-password\r\n",
                            )
                            .await;
                    }
                }
            });
        });

        let observer = Arc::new(TestObserver::new());
        let client = ChannelsClient::new().unwrap();
        client.set_observer(Some(Box::new(SharedObserver(Arc::clone(&observer)))));

        let mut config = local_network_config(port);
        config.tls = true;
        config.ca_fingerprint = Some(fingerprint);
        config.sasl = true;
        struct Issuer;
        impl super::IrcCredentialProvider for Issuer {
            fn issue_login(
                &self,
                _network_id: String,
            ) -> Result<super::IrcIssuedLogin, super::IrcCredentialError> {
                Ok(super::IrcIssuedLogin {
                    nickname: String::new(),
                    username: "ada".to_owned(),
                    password: "super-secret-password".to_owned(),
                })
            }

            fn login_refused(&self, _network_id: String) {}
        }
        client.set_credential_provider(Some(Box::new(Issuer)));
        client.configure_networks(vec![config], vec![]).unwrap();

        let server = wait_for_buffer_id(&client, IrcTarget::Server, |_| true);
        let lines = observer.wait_for_lines(&client, server, |lines| {
            lines
                .iter()
                .any(|line| line.kind == super::IrcLineKind::Error)
        });
        for line in &lines {
            assert!(
                !line.plain_text.contains("super-secret-password"),
                "password leaked into snapshot: {}",
                line.plain_text
            );
        }
        assert!(
            lines
                .iter()
                .any(|line| line.plain_text == "The server did not accept the sign-in (904)")
        );

        client.shutdown();
        server_thread.join().unwrap();
    }

    #[test]
    fn members_are_fetched_on_demand_per_buffer_and_member_events_are_buffer_scoped() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();

        let general = subspace_client_irc::BufferKey {
            network: subspace_client_irc::NetworkId("local".into()),
            target: subspace_client_irc::Target::Channel("#general".into()),
        };
        let random = subspace_client_irc::BufferKey {
            network: subspace_client_irc::NetworkId("local".into()),
            target: subspace_client_irc::Target::Channel("#random".into()),
        };
        let now = chrono::Utc::now();
        let generation = {
            let mut model = client.inner.model.lock().unwrap();
            let generation = model.configs.values().next().unwrap().generation;
            let initial = super::apply_updates(
                &mut model,
                vec![
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Joined {
                            buffer: general.clone(),
                        }),
                    ),
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Joined {
                            buffer: random.clone(),
                        }),
                    ),
                ],
                now,
            );
            assert!(initial.changed);
            generation
        };

        let snapshot = client.snapshot();
        let general_id = snapshot
            .buffers
            .iter()
            .find(|buffer| {
                buffer.key.target
                    == IrcTarget::Channel {
                        name: "#general".into(),
                    }
            })
            .unwrap()
            .id;

        // A MemberJoined event on an existing buffer must not flag snapshot state_changed
        // and must only mark the affected buffer.
        {
            let mut model = client.inner.model.lock().unwrap();
            let changed = super::apply_updates(
                &mut model,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::MemberJoined {
                        buffer: general.clone(),
                        member: subspace_client_irc::Member {
                            nick: "bob".into(),
                            prefixes: "@".into(),
                            away: false,
                            account: Some("bob".into()),
                        },
                    }),
                )],
                now,
            );
            assert!(
                !changed.changed,
                "member roster updates must not invalidate snapshot metadata"
            );
            assert_eq!(changed.buffers.len(), 1);
            assert!(changed.buffers[&general].changed_in_place);
            assert!(!changed.buffers.contains_key(&random));
        }

        let members = client.members(general_id).unwrap();
        assert_eq!(members.len(), 1);
        assert_eq!(members[0].nick, "bob");
        assert_eq!(members[0].prefixes, "@");
        assert!(matches!(
            client.members(999_999),
            Err(ChannelsError::BufferNotFound)
        ));

        // A ReadMarker that does not change unread counts must not set state_changed.
        {
            let mut model = client.inner.model.lock().unwrap();
            let changed = super::apply_updates(
                &mut model,
                vec![(
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::ReadMarker {
                        buffer: general.clone(),
                        time: now,
                    }),
                )],
                now,
            );
            assert!(
                !changed.changed,
                "a no-op read marker must not invalidate snapshot metadata"
            );
            assert_eq!(changed.buffers.len(), 1);
            assert!(changed.buffers[&general].changed_in_place);
        }
    }

    #[test]
    fn folded_fingerprint_detects_insert_remove_and_replacement_without_cloning() {
        let mut set = std::collections::HashSet::new();
        let empty = super::folded_fingerprint(&set);
        set.insert(10);
        let one = super::folded_fingerprint(&set);
        assert_ne!(empty, one);

        set.insert(20);
        let two = super::folded_fingerprint(&set);
        assert_ne!(one, two);

        // 1-for-1 replacement keeps the same length.
        set.remove(&20);
        set.insert(30);
        let replaced = super::folded_fingerprint(&set);
        assert_ne!(two, replaced);

        // Restoring the original elements produces the identical fingerprint.
        set.remove(&30);
        set.insert(20);
        assert_eq!(super::folded_fingerprint(&set), two);
    }

    #[test]
    fn mark_read_through_skips_when_newer_unseen_line_exists() {
        let client = ChannelsClient::new().unwrap();
        let mut config = local_network_config(1);
        config.auto_connect = false;
        client.configure_networks(vec![config], vec![]).unwrap();
        client
            .open_query("local".to_owned(), "bob".to_owned())
            .unwrap();
        let deadline = Instant::now() + WAIT;
        while history_state(&client.snapshot()).is_none() {
            assert!(Instant::now() < deadline, "no query buffer");
            std::thread::sleep(Duration::from_millis(5));
        }
        let make_line = |id: &str, time: &str, text: &str| {
            serde_json::from_value(serde_json::json!({
                "buffer": {"network": "local", "target": {"Query": "bob"}},
                "id": id,
                "time": time,
                "kind": "Privmsg",
                "from": "bob",
                "account": null,
                "text": text,
                "highlight": false,
                "own": false,
            }))
            .unwrap()
        };
        {
            let mut model = client.inner.model.lock().unwrap();
            let generation = model.configs.values().next().unwrap().generation;
            super::apply_updates(
                &mut model,
                vec![
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(
                            make_line("m1", "2026-12-09T12:00:00Z", "first"),
                        )),
                    ),
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(
                            make_line("m2", "2026-12-09T12:00:01Z", "second"),
                        )),
                    ),
                ],
                chrono::Utc::now(),
            );
        }
        let before = client.snapshot();
        let buffer = before
            .buffers
            .iter()
            .find(|buffer| buffer.key == bob())
            .unwrap();
        assert_eq!(buffer.unread_count, 2);
        let lines = client.lines(buffer.id, IrcLineAnchor::Newest, 10).unwrap();
        assert_eq!(lines.len(), 2);
        let older_seq = lines[0].seq;
        let newest_seq = lines[1].seq;
        assert!(newest_seq > older_seq);

        // Stale visible watermark must not clear unread counts or advance the read marker.
        client
            .mark_read_through(buffer.id, Some(older_seq))
            .unwrap();
        let after_stale = client.snapshot();
        let stale_buf = after_stale
            .buffers
            .iter()
            .find(|candidate| candidate.id == buffer.id)
            .unwrap();
        assert_eq!(stale_buf.unread_count, 2);

        // Matching the newest line clears unread counts.
        client
            .mark_read_through(buffer.id, Some(newest_seq))
            .unwrap();
        let after_current = client.snapshot();
        let current_buf = after_current
            .buffers
            .iter()
            .find(|candidate| candidate.id == buffer.id)
            .unwrap();
        assert_eq!(current_buf.unread_count, 0);

        // Add >200 newer lines plus an UNREAD earlier backfill BEFORE the start of
        // Swift's 200-line window (whose seq is higher than the tail line):
        // reaching the bottom (`tail_seq`) must clear the badge instead of getting stuck.
        {
            let mut model = client.inner.model.lock().unwrap();
            let generation = model.configs.values().next().unwrap().generation;
            let key = model.buffers.key(buffer.id).unwrap();
            let mut updates = Vec::new();
            for offset in 0..205 {
                let ts = chrono::DateTime::parse_from_rfc3339("2026-12-09T12:00:05Z")
                    .unwrap()
                    .with_timezone(&chrono::Utc)
                    + chrono::Duration::seconds(offset);
                updates.push((
                    Some(generation),
                    subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(
                        make_line(&format!("m-win-{offset}"), &ts.to_rfc3339(), "window fill"),
                    )),
                ));
            }
            updates.push((
                Some(generation),
                subspace_client_irc::Update::Event(subspace_client_irc::Event::Backfill {
                    buffer: key,
                    lines: vec![make_line(
                        "m-backfill-outside-window",
                        "2026-12-09T12:00:03Z",
                        "unread earlier outside 200-line window",
                    )],
                }),
            ));
            super::apply_updates(&mut model, updates, chrono::Utc::now());
        }
        let window_200 = client.lines(buffer.id, IrcLineAnchor::Newest, 200).unwrap();
        let tail_seq = window_200.last().unwrap().seq;
        let all_lines = client.lines(buffer.id, IrcLineAnchor::Newest, 250).unwrap();
        let backfill_seq = all_lines
            .iter()
            .find(|line| line.msgid.as_deref() == Some("m-backfill-outside-window"))
            .unwrap()
            .seq;
        assert!(
            backfill_seq > tail_seq,
            "earlier unread backfill outside the 200-line window has a higher seq than tail"
        );
        assert!(
            !window_200.iter().any(|line| line.seq == backfill_seq),
            "backfill line must sit outside the 200-line window"
        );

        // Receipt at the bottom (`tail_seq`) succeeds despite the higher-seq earlier unread backfill.
        client.mark_read_through(buffer.id, Some(tail_seq)).unwrap();
        let cleared = client
            .snapshot()
            .buffers
            .into_iter()
            .find(|candidate| candidate.id == buffer.id)
            .unwrap();
        assert_eq!(cleared.unread_count, 0);

        // An already-read backfill line (older than the read marker) also never vetoes a receipt.
        {
            let mut model = client.inner.model.lock().unwrap();
            let generation = model.configs.values().next().unwrap().generation;
            let key = model.buffers.key(buffer.id).unwrap();
            super::apply_updates(
                &mut model,
                vec![
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Line(
                            make_line("m4", "2026-12-09T12:10:10Z", "visible unread"),
                        )),
                    ),
                    (
                        Some(generation),
                        subspace_client_irc::Update::Event(subspace_client_irc::Event::Backfill {
                            buffer: key,
                            lines: vec![make_line(
                                "m-old-read",
                                "2026-12-09T11:59:00Z",
                                "already read older history",
                            )],
                        }),
                    ),
                ],
                chrono::Utc::now(),
            );
        }
        let lines_after_old_backfill = client.lines(buffer.id, IrcLineAnchor::Newest, 10).unwrap();
        let m4_seq = lines_after_old_backfill.last().unwrap().seq;
        let all_after_old = client.lines(buffer.id, IrcLineAnchor::Newest, 300).unwrap();
        let old_read_seq = all_after_old
            .iter()
            .find(|line| line.msgid.as_deref() == Some("m-old-read"))
            .unwrap()
            .seq;
        assert!(old_read_seq > m4_seq);

        client.mark_read_through(buffer.id, Some(m4_seq)).unwrap();
        let cleared_after_old = client
            .snapshot()
            .buffers
            .into_iter()
            .find(|candidate| candidate.id == buffer.id)
            .unwrap();
        assert_eq!(cleared_after_old.unread_count, 0);
        client.shutdown();
    }
}

/// Seams a Tear host drives. Compiled only with `tear-faults`, which the app build leaves off.
#[cfg(feature = "tear-faults")]
impl ChannelsClient {
    /// Plants a named fault: `drop-pending-on-reconfigure` leaves the sends a
    /// reconfigure no longer covers pending instead of retiring them.
    pub fn plant_fault(&self, fault: &str) {
        if let Ok(mut faults) = self.inner.faults.lock() {
            faults.planted.push(fault.to_owned());
        }
    }

    /// Holds, instead of dispatching, each send whose text is `text`, so it
    /// stays pending until a reconfigure or a disconnect settles it.
    pub fn hold_send_text(&self, text: &str) {
        if let Ok(mut faults) = self.inner.faults.lock() {
            faults.held_text = Some(text.to_owned());
        }
    }

    /// How many sends `hold_send_text` has held so far.
    pub fn held_sends(&self) -> u64 {
        self.inner.faults.lock().map_or(0, |faults| faults.held)
    }

    fn fault_planted(&self, fault: &str) -> bool {
        self.inner
            .faults
            .lock()
            .is_ok_and(|faults| faults.planted.iter().any(|planted| planted == fault))
    }

    fn holds_send(&self, command: &Command) -> bool {
        let Command::SendText { text, .. } = command else {
            return false;
        };
        let Ok(mut faults) = self.inner.faults.lock() else {
            return false;
        };
        if faults.held_text.as_deref() != Some(text.as_str()) {
            return false;
        }
        faults.held += 1;
        true
    }
}
