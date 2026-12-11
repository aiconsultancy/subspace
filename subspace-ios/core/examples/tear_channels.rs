//! The Channels client, served with `tear_host::serve_tests`.
//!
//! The host runs the real `ChannelsClient` against a loopback IRC server it starts for each trial.
//! Actions configure the network, attach and clear an observer, send, mark read, page history,
//! feed the server a line, connect, disconnect, join, shut down, and reconfigure while a send is
//! pending. A round runs two actions at once. Every call must return within a watchdog, every send
//! must settle, a reconfigure must settle the send it leaves behind, reads after shutdown must leave
//! the snapshot as it was, and each buffer's newest anchor must match its newest line.
//!
//! `--plant-bug` plants `drop-pending-on-reconfigure` through the `tear-faults` seam, so a
//! reconfigure leaves a send pending instead of retiring it.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, mpsc};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use subspace_mobile_core::channels::{
    ChannelsChange, ChannelsClient, ChannelsError, ChannelsObserver, ChannelsSnapshot,
    IrcConnectionStatus, IrcLineAnchor, IrcNetworkConfig, IrcSendOutcome, IrcTarget, NetworkPath,
};
use tear_host::{
    Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World, parallel_round, serve_tests,
};

/// The planted bug `--plant-bug` turns on: a window ignores its anchor.
const BUG: &str = "window-ignores-anchor";
/// The bug `--bug-name` plants instead: a reconfigure leaves a held send pending.
const BUG_PENDING: &str = "drop-pending-on-reconfigure";
const NETWORK: &str = "local";
const CHANNEL: &str = "#general";
/// The text of the one send the reconfigure action holds pending.
const HELD_TEXT: &str = "held by tear";
/// Longest a call may run before the trial counts as stalled.
const STALL: Duration = Duration::from_secs(10);
/// Longest the held send may take to settle once the network reconfigures.
const SETTLE: Duration = Duration::from_secs(2);
/// Longest the reconfigure action waits for the network and the held send to be ready.
const READY: Duration = Duration::from_secs(2);
/// Most lines one `lines` window returns.
const WINDOW: u32 = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Config {
    Add,
    Reconfigure,
    Remove,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChannelsAction {
    Configure { change: Config },
    SetObserver { attach: bool },
    Send { text: String },
    MarkRead,
    LoadHistory,
    Inject,
    Connect,
    Disconnect,
    Join,
    ReconfigureWithHeldSend,
    AnchoredWindow,
    Shutdown,
}

/// What a call answered: its error, a send's outcome, and whether a read left the snapshot alone.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelsReply {
    pub error: Option<String>,
    pub outcome: Option<String>,
    pub unchanged: Option<bool>,
}

impl ChannelsReply {
    fn error(error: Option<impl std::fmt::Debug>) -> Self {
        Self {
            error: error.map(|error| format!("{error:?}")),
            outcome: None,
            unchanged: None,
        }
    }

    fn outcome(outcome: &str) -> Self {
        Self {
            error: None,
            outcome: Some(outcome.to_owned()),
            unchanged: None,
        }
    }

    /// The call had no buffer to act on, so it never reached the client.
    fn no_buffer() -> Self {
        Self {
            error: Some("BufferNotFound".to_owned()),
            outcome: Some("no-buffer".to_owned()),
            unchanged: Some(true),
        }
    }

    fn read(error: Option<impl std::fmt::Debug>, unchanged: bool) -> Self {
        Self {
            unchanged: Some(unchanged),
            ..Self::error(error)
        }
    }
}

/// The oracle. `configured` is None once a concurrent step ran two configure calls.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct ChannelsState {
    pub configured: Option<bool>,
    pub shutdown: bool,
    pub step: usize,
    pub actions: usize,
}

/// The IRC server a trial's network connects to: it registers and joins, and echoes messages.
struct MockIrc {
    port: u16,
    peers: Peers,
    stop: Arc<AtomicBool>,
}

type Peers = Arc<Mutex<Vec<Arc<Mutex<TcpStream>>>>>;

impl MockIrc {
    fn start() -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let peers: Peers = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (serving_peers, serving_stop) = (Arc::clone(&peers), Arc::clone(&stop));
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if serving_stop.load(Ordering::SeqCst) {
                    break;
                }
                if let Ok(stream) = stream {
                    let peers = Arc::clone(&serving_peers);
                    std::thread::spawn(move || serve(stream, &peers));
                }
            }
        });
        Ok(Self { port, peers, stop })
    }

    fn inject(&self) {
        let line = ":bob!bob@host PRIVMSG #general :hello from bob\r\n";
        for peer in self.peers.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            let mut peer = peer.lock().unwrap_or_else(|e| e.into_inner());
            let _ = peer.write_all(line.as_bytes());
        }
    }
}

impl Drop for MockIrc {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(("127.0.0.1", self.port));
    }
}

fn serve(stream: TcpStream, peers: &Peers) {
    let Ok(writer) = stream.try_clone() else {
        return;
    };
    let writer = Arc::new(Mutex::new(writer));
    peers
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .push(Arc::clone(&writer));
    for line in BufReader::new(stream).lines() {
        let Ok(line) = line else {
            break;
        };
        if let Some(reply) = irc_reply(&line) {
            let mut writer = writer.lock().unwrap_or_else(|e| e.into_inner());
            let _ = writer.write_all(reply.as_bytes());
        }
    }
}

fn irc_reply(line: &str) -> Option<String> {
    if line == "CAP LS 302" {
        return Some(":irc.test CAP * LS :message-tags echo-message\r\n".to_owned());
    }
    if let Some(request) = line.strip_prefix("CAP REQ :") {
        return Some(format!(":irc.test CAP * ACK :{request}\r\n"));
    }
    if line == "CAP END" {
        return Some(
            ":irc.test 001 ada :Welcome to irc.test\r\n:irc.test 376 ada :End of MOTD\r\n"
                .to_owned(),
        );
    }
    if line.starts_with("JOIN #general") {
        return Some(
            concat!(
                ":ada!ada@host JOIN #general\r\n",
                ":irc.test 353 ada = #general :ada bob\r\n",
                ":irc.test 366 ada #general :End of /NAMES list.\r\n",
            )
            .to_owned(),
        );
    }
    line.starts_with("PRIVMSG #general :")
        .then(|| format!(":ada!ada@host {line}\r\n"))
}

struct Counter(Arc<AtomicUsize>);

impl ChannelsObserver for Counter {
    fn on_change(&self, _change: ChannelsChange) {
        self.0.fetch_add(1, Ordering::SeqCst);
    }
}

/// Runs `call` on its own thread, failing the trial if it does not return within `STALL`.
fn guarded<T: Send + 'static>(
    name: &'static str,
    call: impl FnOnce() -> T + Send + 'static,
) -> Result<T, Failure> {
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = sender.send(call());
    });
    receiver
        .recv_timeout(STALL)
        .map_err(|_| Failure::assert("no-deadlock", format!("{name} did not return")))
}

/// The newest line's seq in the joined channel's buffer, if it holds any line.
fn newest_seq(client: &ChannelsClient, buffer: u64) -> Option<i64> {
    client
        .snapshot()
        .buffers
        .iter()
        .find(|candidate| candidate.id == buffer)
        .and_then(|candidate| candidate.newest_seq)
}

fn channel_key() -> IrcTarget {
    IrcTarget::Channel {
        name: CHANNEL.to_owned(),
    }
}

/// The id of the joined channel's buffer, as the snapshot names it.
fn buffer_id(client: &ChannelsClient) -> Option<u64> {
    client
        .snapshot()
        .buffers
        .iter()
        .find(|buffer| buffer.key.network_id == NETWORK && buffer.key.target == channel_key())
        .map(|buffer| buffer.id)
}

/// Whether the network is connected and the channel joined, so a send can settle.
fn ready(client: &ChannelsClient) -> bool {
    let snapshot: ChannelsSnapshot = client.snapshot();
    let connected = snapshot.networks.iter().any(|network| {
        network.id == NETWORK && matches!(network.status, IrcConnectionStatus::Connected { .. })
    });
    let joined = snapshot
        .buffers
        .iter()
        .any(|buffer| buffer.key.target == channel_key() && buffer.joined);
    connected && joined
}

/// Polls `find` until it yields a value or `READY` passes.
fn wait_for<T>(find: impl Fn() -> Option<T>) -> Option<T> {
    let deadline = Instant::now() + READY;
    while Instant::now() < deadline {
        if let Some(found) = find() {
            return Some(found);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    find()
}

/// Polls `condition` until it holds or `READY` passes.
fn within_ready(condition: impl Fn() -> bool) -> bool {
    let deadline = Instant::now() + READY;
    while Instant::now() < deadline {
        if condition() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    condition()
}

/// The Channels client a trial opens, with the loopback IRC server it connects to.
pub struct ChannelsApp {
    client: Arc<ChannelsClient>,
    runtime: Arc<tokio::runtime::Runtime>,
    irc: Arc<MockIrc>,
    observed: Arc<AtomicUsize>,
    /// The network's last configuration, held across each configure so a reconfigure
    /// always changes it. None when the network is removed.
    configured: Mutex<Option<Config>>,
    /// Set by a shutdown, so later waits return at once instead of timing out a round.
    stopped: AtomicBool,
}

impl ChannelsApp {
    fn network(&self, change: Config) -> Vec<IrcNetworkConfig> {
        if change == Config::Remove {
            return Vec::new();
        }
        let realname = if change == Config::Add {
            "Ada"
        } else {
            "Ada Lovelace"
        };
        vec![IrcNetworkConfig {
            id: NETWORK.to_owned(),
            name: "Local".to_owned(),
            host: "127.0.0.1".to_owned(),
            port: self.irc.port,
            tls: false,
            nickname: "ada".to_owned(),
            alt_nicks: Vec::new(),
            username: "ada".to_owned(),
            realname: realname.to_owned(),
            sasl: false,
            channels: vec![CHANNEL.to_owned()],
            auto_connect: true,
            highlights: Vec::new(),
            ca_fingerprint: None,
            path: NetworkPath::ExistingNetwork,
        }]
    }

    fn lock_configured(&self) -> MutexGuard<'_, Option<Config>> {
        self.configured.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn run(&self, action: ChannelsAction) -> Result<ChannelsReply, Failure> {
        let client = Arc::clone(&self.client);
        match action {
            ChannelsAction::Configure { change } => {
                let mut configured = self.lock_configured();
                let configs = self.network(change);
                let result = guarded("configure_networks", move || {
                    client.configure_networks(configs, Vec::new())
                })?;
                if result.is_ok() {
                    *configured = (change != Config::Remove).then_some(change);
                }
                Ok(ChannelsReply::error(result.err()))
            }
            ChannelsAction::SetObserver { attach } => {
                let observer = attach.then(|| {
                    Box::new(Counter(Arc::clone(&self.observed))) as Box<dyn ChannelsObserver>
                });
                guarded("set_observer", move || client.set_observer(observer))?;
                Ok(ChannelsReply::error(None::<String>))
            }
            ChannelsAction::Send { text } => match buffer_id(&self.client) {
                Some(buffer) => self.send(buffer, text),
                None => Ok(ChannelsReply::no_buffer()),
            },
            ChannelsAction::MarkRead => match buffer_id(&self.client) {
                Some(buffer) => {
                    let read = guarded("mark_read", move || {
                        let before = client.snapshot();
                        let result = client.mark_read(buffer);
                        (result.err(), before == client.snapshot())
                    })?;
                    Ok(ChannelsReply::read(read.0, read.1))
                }
                None => Ok(ChannelsReply::no_buffer()),
            },
            ChannelsAction::LoadHistory => match buffer_id(&self.client) {
                Some(buffer) => {
                    let read = guarded("load_history", move || {
                        let before = client.snapshot();
                        let result = client.load_history(buffer, 50);
                        (result.err(), before == client.snapshot())
                    })?;
                    Ok(ChannelsReply::read(read.0, read.1))
                }
                None => Ok(ChannelsReply::no_buffer()),
            },
            ChannelsAction::Inject => {
                let irc = Arc::clone(&self.irc);
                guarded("inject", move || irc.inject())?;
                Ok(ChannelsReply::error(None::<String>))
            }
            ChannelsAction::Connect => {
                let result = guarded("connect_network", move || {
                    client.connect_network(NETWORK.to_owned())
                })?;
                Ok(ChannelsReply::error(result.err()))
            }
            ChannelsAction::Disconnect => {
                let result = guarded("disconnect_network", move || {
                    client.disconnect_network(NETWORK.to_owned(), "tear".to_owned())
                })?;
                Ok(ChannelsReply::error(result.err()))
            }
            ChannelsAction::Join => {
                let result = guarded("join_channel", move || {
                    client.join_channel(NETWORK.to_owned(), CHANNEL.to_owned(), None)
                })?;
                Ok(ChannelsReply::error(result.err()))
            }
            ChannelsAction::ReconfigureWithHeldSend => self.reconfigure_with_held_send(),
            ChannelsAction::AnchoredWindow => self.anchored_window(),
            ChannelsAction::Shutdown => {
                self.stopped.store(true, Ordering::SeqCst);
                guarded("shutdown", move || client.shutdown())?;
                Ok(ChannelsReply::error(None::<String>))
            }
        }
    }

    fn send(&self, buffer: u64, text: String) -> Result<ChannelsReply, Failure> {
        let client = Arc::clone(&self.client);
        let runtime = Arc::clone(&self.runtime);
        let settled = guarded("send_message", move || {
            runtime.block_on(async {
                tokio::time::timeout(STALL, client.send_message(buffer, text, None)).await
            })
        })?;
        Self::settled_reply(settled)
    }

    /// Reports how a send settled, or fails when it did not settle at all.
    fn settled_reply(
        settled: Result<
            Result<IrcSendOutcome, subspace_mobile_core::channels::ChannelsError>,
            tokio::time::error::Elapsed,
        >,
    ) -> Result<ChannelsReply, Failure> {
        let Ok(result) = settled else {
            return Err(Failure::assert("send-settles", "a send did not settle"));
        };
        Ok(match result {
            Ok(outcome) => ChannelsReply::outcome(match outcome {
                IrcSendOutcome::Sent => "sent",
                IrcSendOutcome::Failed { .. } => "failed",
                IrcSendOutcome::Uncertain => "uncertain",
            }),
            Err(error) => ChannelsReply::error(Some(error)),
        })
    }

    /// Reads the lines before the newest one. A correct window holds none at or after that anchor.
    fn anchored_window(&self) -> Result<ChannelsReply, Failure> {
        let Some((buffer, newest)) = wait_for(|| {
            let buffer = buffer_id(&self.client)?;
            Some((buffer, newest_seq(&self.client, buffer)?))
        }) else {
            return Ok(ChannelsReply::outcome("skipped"));
        };
        let client = Arc::clone(&self.client);
        let window = guarded("lines", move || {
            client.lines(buffer, IrcLineAnchor::Before { seq: newest }, WINDOW)
        })?;
        Ok(match window {
            Ok(lines) if lines.iter().all(|line| line.seq < newest) => {
                ChannelsReply::outcome("window-ok")
            }
            Ok(_) => ChannelsReply::outcome("window-leaked"),
            // A network removed by a concurrent configure takes its buffers with it.
            Err(ChannelsError::BufferNotFound | ChannelsError::RuntimeStopped) => {
                ChannelsReply::outcome("skipped")
            }
            Err(error) => ChannelsReply::error(Some(error)),
        })
    }

    /// Holds a send pending, reconfigures the network so the client must retire it, and checks the
    /// send settles. The network config alternates, so every reconfigure changes the generation.
    fn reconfigure_with_held_send(&self) -> Result<ChannelsReply, Failure> {
        if self.stopped.load(Ordering::SeqCst) {
            return Ok(ChannelsReply::outcome("skipped"));
        }
        let Some(_) = buffer_id(&self.client) else {
            return Ok(ChannelsReply::no_buffer());
        };
        let mut configured = self.lock_configured();
        if !within_ready(|| ready(&self.client)) {
            return Ok(ChannelsReply::outcome("skipped"));
        }
        let change = if *configured == Some(Config::Add) {
            Config::Reconfigure
        } else {
            Config::Add
        };
        let held_before = self.client.held_sends();
        self.client.hold_send_text(HELD_TEXT);
        let (sender, receiver) = mpsc::channel();
        let (client, runtime) = (Arc::clone(&self.client), Arc::clone(&self.runtime));
        std::thread::spawn(move || {
            let Some(buffer) = buffer_id(&client) else {
                return;
            };
            let settled = runtime.block_on(async {
                tokio::time::timeout(
                    STALL,
                    client.send_message(buffer, HELD_TEXT.to_owned(), None),
                )
                .await
            });
            let _ = sender.send(settled);
        });
        if !within_ready(|| self.client.held_sends() > held_before) {
            return Ok(ChannelsReply::outcome("skipped"));
        }
        let configs = self.network(change);
        let client = Arc::clone(&self.client);
        let result = guarded("configure_networks", move || {
            client.configure_networks(configs, Vec::new())
        })?;
        if let Some(error) = result.err() {
            // A shutdown that overlapped this action stops the runtime first, which is a skip.
            return Ok(match error {
                subspace_mobile_core::channels::ChannelsError::RuntimeStopped => {
                    ChannelsReply::outcome("skipped")
                }
                error => ChannelsReply::error(Some(error)),
            });
        }
        *configured = Some(change);
        let Ok(settled) = receiver.recv_timeout(SETTLE) else {
            return Err(Failure::assert(
                "send-settles",
                "a send held through a reconfigure did not settle",
            ));
        };
        Self::settled_reply(settled)
    }
}

struct ChannelsHost;

impl Host for ChannelsHost {
    type App = ChannelsApp;
    type Action = ChannelsAction;
    type Reply = ChannelsReply;
    type Snap = ();

    fn open(&self, ctx: &HostCtx) -> Result<ChannelsApp, Failure> {
        let client =
            ChannelsClient::new().map_err(|e| Failure::assert("client", format!("{e:?}")))?;
        if let Some(bug @ (BUG | BUG_PENDING)) = ctx.bug.as_deref() {
            client.plant_fault(bug);
        }
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| Failure::assert("runtime", e.to_string()))?;
        let irc = MockIrc::start().map_err(|e| Failure::assert("irc", e.to_string()))?;
        Ok(ChannelsApp {
            client,
            runtime: Arc::new(runtime),
            irc: Arc::new(irc),
            observed: Arc::new(AtomicUsize::new(0)),
            configured: Mutex::new(None),
            stopped: AtomicBool::new(false),
        })
    }

    fn act(
        &self,
        app: &mut ChannelsApp,
        action: ChannelsAction,
        _ctx: &HostCtx,
    ) -> Result<ChannelsReply, Failure> {
        app.run(action)
    }

    fn round(
        &self,
        app: &mut ChannelsApp,
        actions: Vec<ChannelsAction>,
        _ctx: &HostCtx,
    ) -> Result<Vec<ChannelsReply>, Failure> {
        parallel_round(app, actions, |app: &ChannelsApp, action| app.run(action))
    }
}

struct ChannelsTest;

impl Test for ChannelsTest {
    type State = ChannelsState;
    type Action = ChannelsAction;

    fn info(&self) -> TestInfo {
        TestInfo {
            id: "channels".to_owned(),
            description: Some(
                "the Channels client, configured, read, sent to and shut down in concurrent rounds"
                    .to_owned(),
            ),
            max_steps: Some(12),
            bug: Some(BUG.to_owned()),
            services: None,
            hosts: vec!["channels".to_owned()],
            concurrency: Some(2),
            allow_pending: None,
            processes: None,
        }
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("channels", ChannelsHost)
    }

    fn state(&self) -> ChannelsState {
        ChannelsState::default()
    }

    fn choices(&self, _w: &World<'_, ChannelsState>) -> Vec<Choice<ChannelsAction>> {
        vec![
            Choice::exact(ChannelsAction::Configure {
                change: Config::Add,
            })
            .weight(2),
            Choice::exact(ChannelsAction::Configure {
                change: Config::Reconfigure,
            }),
            Choice::exact(ChannelsAction::Configure {
                change: Config::Remove,
            }),
            Choice::exact(ChannelsAction::SetObserver { attach: true }),
            Choice::exact(ChannelsAction::SetObserver { attach: false }),
            Choice::exact(ChannelsAction::Send {
                text: "hello".to_owned(),
            })
            .weight(3),
            Choice::exact(ChannelsAction::MarkRead),
            Choice::exact(ChannelsAction::LoadHistory),
            Choice::exact(ChannelsAction::Inject).weight(2),
            Choice::exact(ChannelsAction::Connect),
            Choice::exact(ChannelsAction::Disconnect),
            Choice::exact(ChannelsAction::Join),
            Choice::exact(ChannelsAction::ReconfigureWithHeldSend).weight(2),
            Choice::exact(ChannelsAction::AnchoredWindow).weight(2),
            Choice::exact(ChannelsAction::Shutdown),
        ]
    }

    fn act(&self, w: &mut World<'_, ChannelsState>, action: ChannelsAction) -> Result<(), Failure> {
        if w.state.step != w.step {
            w.state.step = w.step;
            w.state.actions = 0;
        }
        w.state.actions += 1;
        w.send("channels", action);
        Ok(())
    }

    fn reply(
        &self,
        w: &mut World<'_, ChannelsState>,
        sent: &Sent,
        reply: Value,
    ) -> Result<(), Failure> {
        let action = sent.decode::<ChannelsAction>()?;
        let reply: ChannelsReply = serde_json::from_value(reply)
            .map_err(|e| Failure::assert("reply", format!("invalid channels reply: {e}")))?;
        let alone = w.state.actions == 1;
        let stopped = reply.error.as_deref() == Some("RuntimeStopped")
            || reply.outcome.as_deref() == Some("no-buffer");
        match action {
            ChannelsAction::Configure { change } if reply.error.is_none() => {
                w.state.configured = alone.then_some(change != Config::Remove);
            }
            ChannelsAction::ReconfigureWithHeldSend => match reply.outcome.as_deref() {
                Some("uncertain") => w.state.configured = alone.then_some(true),
                Some("skipped" | "no-buffer") => {}
                _ => {
                    return Err(Failure::assert(
                        "held-send-settles",
                        format!("a held send through a reconfigure answered {reply:?}"),
                    ));
                }
            },
            ChannelsAction::AnchoredWindow => match reply.outcome.as_deref() {
                Some("window-ok" | "skipped" | "no-buffer") => {}
                _ => {
                    return Err(Failure::assert(
                        "window-anchor",
                        format!("a window before the newest line leaked it: {reply:?}"),
                    ));
                }
            },
            ChannelsAction::Shutdown => w.state.shutdown = true,
            ChannelsAction::Send { .. } if alone && w.state.shutdown && !stopped => {
                return Err(Failure::assert(
                    "send-after-shutdown",
                    format!("a send after shutdown answered {reply:?}"),
                ));
            }
            ChannelsAction::MarkRead | ChannelsAction::LoadHistory if alone && w.state.shutdown => {
                let settled = stopped && reply.unchanged == Some(true);
                if !settled {
                    return Err(Failure::assert(
                        "read-after-shutdown",
                        format!("a read after shutdown answered {reply:?}"),
                    ));
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn check(&self, w: &World<'_, ChannelsState>) -> Result<(), Failure> {
        let client = &w.app::<ChannelsApp>("channels").client;
        let snapshot = client.snapshot();
        if w.state.configured == Some(false) && !snapshot.networks.is_empty() {
            return Err(Failure::assert(
                "removed-network-listed",
                "a removed network is still in the snapshot",
            ));
        }
        for buffer in &snapshot.buffers {
            let Ok(window) = client.lines(buffer.id, IrcLineAnchor::Newest, WINDOW) else {
                continue;
            };
            let later = client.snapshot();
            let Some(after) = later
                .buffers
                .iter()
                .find(|candidate| candidate.id == buffer.id)
            else {
                continue;
            };
            if !newest_anchor_holds(
                buffer.newest_seq,
                after.newest_seq,
                window.last().map(|line| line.seq),
            ) {
                return Err(Failure::assert(
                    "newest-anchor",
                    format!(
                        "a window's newest seq {:?} is outside the snapshots' {:?}..{:?}",
                        window.last().map(|line| line.seq),
                        buffer.newest_seq,
                        after.newest_seq
                    ),
                ));
            }
        }
        Ok(())
    }
}

/// Whether a window read between two snapshots agrees with them. The pump keeps adding lines, so
/// the window may be newer than the first snapshot and older than the second. The newest seq
/// never moves backwards, and a window of a buffer that held lines is never empty.
fn newest_anchor_holds(first: Option<i64>, second: Option<i64>, window: Option<i64>) -> bool {
    let backwards = matches!((first, second), (Some(first), Some(second)) if second < first);
    let window_ok = match window {
        Some(window) => {
            first.is_none_or(|first| window >= first)
                && second.is_none_or(|second| window <= second)
        }
        None => first.is_none(),
    };
    !backwards && window_ok
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(ChannelsTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("channels host error: {err}");
        std::process::exit(1);
    }
}
