//! The Channels client, served with `tear_host::serve_tests`.
//!
//! The host runs the real `ChannelsClient` against a loopback IRC server it starts for each trial.
//! Actions configure the network, attach and clear an observer, send, mark read, page history,
//! feed the server a line, connect, disconnect, join and shut down. A round runs two at once.
//! Every call must return within a watchdog, every send must settle, and after shutdown a read
//! must leave the snapshot as it was.
//!
//! No planted bug yet: the bugs this model targets (the pending-send retirement and the running
//! check in `load_history`) live inside `channels.rs`, which a host cannot switch on without
//! editing the client.

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use subspace_mobile_core::channels::{
    ChannelsClient, ChannelsObserver, ChannelsSnapshot, IrcBufferKey, IrcNetworkConfig,
    IrcSendOutcome, IrcTarget, NetworkPath,
};
use tear_host::{
    Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World, parallel_round, serve_tests,
};

const NETWORK: &str = "local";
const CHANNEL: &str = "#general";
/// The most lines one buffer holds: `HISTORY_MAX` in subspace-irc-core, which is crate-private.
const HISTORY_MAX: usize = 10_000;
/// Longer than any call takes on a loaded machine; a call still running after this is a deadlock.
const STALL: Duration = Duration::from_secs(10);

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
    peers: Arc<Mutex<Vec<Arc<Mutex<TcpStream>>>>>,
    stop: Arc<AtomicBool>,
}

impl MockIrc {
    fn start() -> std::io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let port = listener.local_addr()?.port();
        let peers = Arc::new(Mutex::new(Vec::new()));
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

type Peers = Arc<Mutex<Vec<Arc<Mutex<TcpStream>>>>>;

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
    fn on_snapshot(&self, _snapshot: ChannelsSnapshot) {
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

/// The Channels client a trial opens, with the loopback IRC server it connects to.
pub struct ChannelsApp {
    client: Arc<ChannelsClient>,
    runtime: Arc<tokio::runtime::Runtime>,
    irc: Arc<MockIrc>,
    observed: Arc<AtomicUsize>,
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
            sasl: None,
            channels: vec![CHANNEL.to_owned()],
            auto_connect: true,
            highlights: Vec::new(),
            ca_fingerprint: None,
            path: NetworkPath::ExistingNetwork,
        }]
    }

    fn buffer() -> IrcBufferKey {
        IrcBufferKey {
            network_id: NETWORK.to_owned(),
            target: IrcTarget::Channel {
                name: CHANNEL.to_owned(),
            },
        }
    }

    fn run(&self, action: ChannelsAction) -> Result<ChannelsReply, Failure> {
        let client = Arc::clone(&self.client);
        match action {
            ChannelsAction::Configure { change } => {
                let configs = self.network(change);
                let result = guarded("configure_networks", move || {
                    client.configure_networks(configs, Vec::new())
                })?;
                Ok(ChannelsReply::error(result.err()))
            }
            ChannelsAction::SetObserver { attach } => {
                let observer = attach.then(|| {
                    Box::new(Counter(Arc::clone(&self.observed))) as Box<dyn ChannelsObserver>
                });
                guarded("set_observer", move || client.set_observer(observer))?;
                Ok(ChannelsReply::error(None::<String>))
            }
            ChannelsAction::Send { text } => self.send(text),
            ChannelsAction::MarkRead => {
                let read = guarded("mark_read", move || {
                    let before = client.snapshot();
                    let result = client.mark_read(Self::buffer());
                    let unchanged = before == client.snapshot();
                    (result.err(), unchanged)
                })?;
                Ok(ChannelsReply {
                    error: read.0.map(|e| format!("{e:?}")),
                    outcome: None,
                    unchanged: Some(read.1),
                })
            }
            ChannelsAction::LoadHistory => {
                let read = guarded("load_history", move || {
                    let before = client.snapshot();
                    let result = client.load_history(Self::buffer(), 50);
                    let unchanged = before == client.snapshot();
                    (result.err(), unchanged)
                })?;
                Ok(ChannelsReply {
                    error: read.0.map(|e| format!("{e:?}")),
                    outcome: None,
                    unchanged: Some(read.1),
                })
            }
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
            ChannelsAction::Shutdown => {
                guarded("shutdown", move || client.shutdown())?;
                Ok(ChannelsReply::error(None::<String>))
            }
        }
    }

    fn send(&self, text: String) -> Result<ChannelsReply, Failure> {
        let client = Arc::clone(&self.client);
        let runtime = Arc::clone(&self.runtime);
        let settled = guarded("send_message", move || {
            runtime.block_on(async {
                tokio::time::timeout(STALL, client.send_message(Self::buffer(), text, None)).await
            })
        })?;
        let Ok(result) = settled else {
            return Err(Failure::assert("send-settles", "a send did not settle"));
        };
        Ok(match result {
            Ok(outcome) => ChannelsReply {
                error: None,
                outcome: Some(
                    match outcome {
                        IrcSendOutcome::Sent => "sent",
                        IrcSendOutcome::Failed { .. } => "failed",
                        IrcSendOutcome::Uncertain => "uncertain",
                    }
                    .to_owned(),
                ),
                unchanged: None,
            },
            Err(error) => ChannelsReply::error(Some(error)),
        })
    }
}

struct ChannelsHost;

impl Host for ChannelsHost {
    type App = ChannelsApp;
    type Action = ChannelsAction;
    type Reply = ChannelsReply;
    type Snap = ();

    fn open(&self, _ctx: &HostCtx) -> Result<ChannelsApp, Failure> {
        let client =
            ChannelsClient::new().map_err(|e| Failure::assert("client", format!("{e:?}")))?;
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
            bug: None,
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
        match action {
            ChannelsAction::Configure { change } if reply.error.is_none() => {
                w.state.configured = (alone).then_some(change != Config::Remove);
            }
            ChannelsAction::Configure { .. } => {}
            ChannelsAction::Shutdown => w.state.shutdown = true,
            ChannelsAction::Send { .. } if alone && w.state.shutdown => {
                if reply.error.as_deref() != Some("RuntimeStopped") {
                    return Err(Failure::assert(
                        "send-after-shutdown",
                        format!("a send after shutdown answered {reply:?}"),
                    ));
                }
            }
            ChannelsAction::MarkRead | ChannelsAction::LoadHistory if alone && w.state.shutdown => {
                let stopped = reply.error.as_deref() == Some("RuntimeStopped");
                let unchanged = reply.unchanged == Some(true);
                if !(stopped && unchanged) {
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
        let snapshot = w.app::<ChannelsApp>("channels").client.snapshot();
        if snapshot
            .buffers
            .iter()
            .any(|buffer| buffer.lines.len() > HISTORY_MAX)
        {
            return Err(Failure::assert(
                "history-bounded",
                "a buffer holds more lines than HISTORY_MAX",
            ));
        }
        if w.state.configured == Some(false) && !snapshot.networks.is_empty() {
            return Err(Failure::assert(
                "removed-network-listed",
                "a removed network is still in the snapshot",
            ));
        }
        Ok(())
    }
}

fn main() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![Box::new(ChannelsTest)];
    if let Err(err) = serve_tests(tests) {
        eprintln!("channels host error: {err}");
        std::process::exit(1);
    }
}
