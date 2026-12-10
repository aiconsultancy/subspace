//! Owns one network's transport, reconnect policy and session delivery.

#[cfg(test)]
mod cleanroom_acceptance;
mod offline;
pub(crate) use offline::refuse_unrouted;
mod secrets;
#[cfg(test)]
mod tests;

use std::collections::VecDeque;
use std::io;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, ReadHalf, WriteHalf};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::time::{self, Instant};

use crate::codec::{self, LineBuffer};
use crate::connection::{self, BoxStream, Timeouts};
use crate::model::{Command, ConnectionStatus, Event, NetworkConfig, Update};
use crate::proto::{self, Message};
use crate::session::{self, Carry, Ending, Output, Session};
use subspace_client_route::Route;

const TICK: Duration = Duration::from_secs(10);
const IDLE_LIMIT: Duration = Duration::from_secs(120);
const PING_LIMIT: Duration = Duration::from_secs(60);
const WRITE_LIMIT: Duration = Duration::from_secs(30);
const READ_BUFFER_SIZE: usize = 4096;
const MAX_RETRY_DELAY_SECS: u64 = 60;

#[derive(Debug)]
pub(crate) enum NetCommand {
    Connect,
    /// The owner gave the network a new route: a network that failed or is
    /// waiting to retry dials again at once.
    RouteChanged,
    Session(Command),
    Shutdown,
}

/// One update for owners, with the owner's generation for the network
/// that produced it.
#[derive(Clone)]
pub(crate) struct QueuedUpdate {
    pub generation: Option<u64>,
    pub update: Update,
}

/// Everything reported to owners, in order: events and reaction updates.
/// The second field is the generation this sink stamps on its updates.
#[derive(Clone, Default)]
pub(crate) struct EventSink(pub Arc<Mutex<VecDeque<QueuedUpdate>>>, pub Option<u64>);

impl EventSink {
    pub fn extend(&self, events: impl IntoIterator<Item = Event>) {
        self.extend_updates(events.into_iter().map(Update::Event));
    }

    pub fn extend_updates(&self, updates: impl IntoIterator<Item = Update>) {
        if let Ok(mut queue) = self.0.lock() {
            queue.extend(updates.into_iter().map(|update| QueuedUpdate {
                generation: self.1,
                update,
            }));
        }
    }

    /// The events reported so far, without reaction updates.
    #[cfg(test)]
    pub fn events(&self) -> Vec<Event> {
        self.0
            .lock()
            .map(|queue| {
                queue
                    .iter()
                    .cloned()
                    .filter_map(|queued| into_event(queued.update))
                    .collect()
            })
            .unwrap_or_default()
    }
}

/// The event an update carries, if it is one.
pub(crate) fn into_event(update: Update) -> Option<Event> {
    match update {
        Update::Event(event) => Some(event),
        _ => None,
    }
}

/// The route a network's next dial takes, which its owner may change while
/// a link is up without ending it.
pub(crate) type SharedRoute = Arc<Mutex<Route>>;

pub(crate) fn set_route(shared: &SharedRoute, route: Route) {
    if let Ok(mut current) = shared.lock() {
        *current = route;
    }
}

pub(crate) async fn run(
    config: NetworkConfig,
    commands: UnboundedReceiver<NetCommand>,
    events: EventSink,
    route: SharedRoute,
) {
    run_routed(config, commands, events, Timeouts::default(), route).await;
}

#[cfg(test)]
async fn run_with(
    config: NetworkConfig,
    commands: UnboundedReceiver<NetCommand>,
    events: EventSink,
    timeouts: Timeouts,
) {
    let route = Arc::new(Mutex::new(config.route.clone()));
    run_routed(config, commands, events, timeouts, route).await;
}

async fn run_routed(
    config: NetworkConfig,
    commands: UnboundedReceiver<NetCommand>,
    events: EventSink,
    timeouts: Timeouts,
    route: SharedRoute,
) {
    let connect_now = config.auto_connect;
    let mut network = Network {
        route,
        config,
        commands,
        events,
        carry: Carry::default(),
        attempt: 0,
    };
    if !connect_now && !network.wait(Waiting::Disconnected).await {
        return;
    }
    loop {
        let end = match network.connect(timeouts).await {
            Ok((stream, peer)) => network.run_link(stream, peer).await,
            Err(end) => end,
        };
        let waiting = match end {
            End::Quit => Waiting::Disconnected,
            End::Shutdown => break,
            End::Fatal(error) => {
                network.status(ConnectionStatus::Failed { error });
                Waiting::Failed
            }
            End::Lost { error, registered } => network.reconnect(error, registered),
            End::Refused(error) => {
                network.refused();
                network.reconnect(error, false)
            }
        };
        if !network.wait(waiting).await {
            break;
        }
    }
}

#[derive(Debug)]
enum End {
    Quit,
    Shutdown,
    Lost {
        error: String,
        registered: bool,
    },
    Fatal(String),
    /// The server did not accept a login it had to accept.
    Refused(String),
}

#[derive(Clone, Copy)]
enum Waiting {
    Disconnected,
    Failed,
    RetryAt(Instant),
}

struct Network {
    route: SharedRoute,
    config: NetworkConfig,
    commands: UnboundedReceiver<NetCommand>,
    events: EventSink,
    carry: Carry,
    attempt: u32,
}

impl Network {
    fn status(&self, status: ConnectionStatus) {
        self.events.extend([Event::Status {
            network: self.config.id.clone(),
            status,
        }]);
    }

    fn reconnect(&mut self, error: String, registered: bool) -> Waiting {
        self.attempt = if registered {
            1
        } else {
            self.attempt.saturating_add(1)
        };
        let delay_secs = backoff(self.attempt);
        self.status(ConnectionStatus::Reconnecting {
            attempt: self.attempt,
            delay_secs,
            error,
        });
        Waiting::RetryAt(Instant::now() + Duration::from_secs(delay_secs))
    }

    async fn wait(&mut self, mut waiting: Waiting) -> bool {
        if matches!(waiting, Waiting::Disconnected) {
            self.status(ConnectionStatus::Disconnected);
        }
        loop {
            let command = tokio::select! {
                command = self.commands.recv() => command,
                () = retry_when_due(waiting) => return true,
            };
            match command {
                None | Some(NetCommand::Shutdown) => return false,
                Some(NetCommand::Connect) => return true,
                Some(NetCommand::RouteChanged) => {
                    if self.config.auto_connect
                        && matches!(waiting, Waiting::Failed | Waiting::RetryAt(_))
                    {
                        self.attempt = 0;
                        return true;
                    }
                }
                Some(NetCommand::Session(Command::Disconnect { .. })) => {
                    self.attempt = 0;
                    waiting = Waiting::Disconnected;
                    self.status(ConnectionStatus::Disconnected);
                }
                Some(NetCommand::Session(command)) => {
                    answer_offline(&self.config, &self.events, &mut self.carry, &command);
                }
            }
        }
    }

    /// Waits for `work` while answering commands: a disconnect or shutdown
    /// abandons it, and other commands are answered as offline.
    async fn while_waiting<T>(&mut self, work: impl Future<Output = T>) -> Result<T, End> {
        tokio::pin!(work);
        loop {
            let command = tokio::select! {
                result = &mut work => return Ok(result),
                command = self.commands.recv() => command,
            };
            match command {
                None | Some(NetCommand::Shutdown) => return Err(End::Shutdown),
                Some(NetCommand::Session(Command::Disconnect { .. })) => return Err(End::Quit),
                Some(NetCommand::Connect | NetCommand::RouteChanged) => {}
                Some(NetCommand::Session(command)) => {
                    answer_offline(&self.config, &self.events, &mut self.carry, &command);
                }
            }
        }
    }

    async fn connect(&mut self, timeouts: Timeouts) -> Result<(BoxStream, Option<IpAddr>), End> {
        self.status(ConnectionStatus::Connecting);
        if let Ok(route) = self.route.lock() {
            self.config.route = route.clone();
        }
        let config = self.config.clone();
        self.while_waiting(connection::connect_to(&config, timeouts))
            .await?
            .map_err(|error| connection_failed(error, &config.host))
    }

    /// The configuration with this connect's secrets, fetched while
    /// commands are still answered.
    async fn secrets(&mut self) -> Result<secrets::Resolved, End> {
        let config = self.config.clone();
        self.while_waiting(secrets::resolve(&config))
            .await?
            .map_err(unresolved)
    }

    /// Tells the network's credential source that its login was refused.
    fn refused(&self) {
        if let Some(source) = secrets::pending_source(&self.config) {
            source.refused();
        }
    }

    /// `peer` is unknown only on a TLS link, which never exposes a login.
    async fn run_link(&mut self, stream: BoxStream, peer: Option<IpAddr>) -> End {
        self.status(ConnectionStatus::Registering);
        if let Some(peer) = peer
            && exposes_login(&self.config, peer)
        {
            return End::Fatal(format!(
                "Not signing in without TLS: {peer} is not this computer"
            ));
        }
        let resolved = match self.secrets().await {
            Ok(resolved) => resolved,
            Err(end) => return end,
        };
        let session = Session::new(resolved.config, self.carry.clone());
        let session = match resolved.issued {
            Some(password) => session::sign_in_with(session, password),
            None => session,
        };
        let mut link = Link::new(stream, session, self.events.clone());
        let end = link.run(&mut self.commands).await;
        self.events.extend(link.session.abandon());
        self.events
            .extend_updates([session::reactions_ended(self.config.id.clone())]);
        self.carry = link.session.into_carry();
        end
    }
}

async fn retry_when_due(waiting: Waiting) {
    match waiting {
        Waiting::RetryAt(deadline) => time::sleep_until(deadline).await,
        Waiting::Disconnected | Waiting::Failed => std::future::pending().await,
    }
}

fn answer_offline(
    config: &NetworkConfig,
    events: &EventSink,
    carry: &mut Carry,
    command: &Command,
) {
    events.extend(session::configure_autojoin(carry, config, command));
    carry.forget(command);
    events.extend(offline::reply(config, command));
    events.extend_updates(offline::refuse_reaction(command));
}

/// A settings error ends the network; a login the source could not issue
/// yet is retried like a lost connection.
fn unresolved(error: secrets::Unresolved) -> End {
    match error {
        secrets::Unresolved::Fatal(error) => End::Fatal(error),
        secrets::Unresolved::Retry(error) => End::Lost {
            error,
            registered: false,
        },
    }
}

/// Whether signing in on this link would send an issued login in clear
/// to another computer: without TLS, only a peer on this computer may get
/// one, whatever name the configuration gives it.
fn exposes_login(config: &NetworkConfig, peer: IpAddr) -> bool {
    !config.tls && secrets::pending_source(config).is_some() && !peer.is_loopback()
}

fn connection_failed(error: connection::ConnectError, host: &str) -> End {
    use connection::ConnectError;
    if error.retryable() {
        let error = match error {
            ConnectError::Io(_) | ConnectError::Timeout { .. } => {
                format!("{error}. {}", connection_help(host))
            }
            _ => error.to_string(),
        };
        End::Lost {
            error,
            registered: false,
        }
    } else {
        End::Fatal(error.to_string())
    }
}

fn connection_help(host: &str) -> &'static str {
    let local = host.trim_end_matches('.').eq_ignore_ascii_case("localhost")
        || host
            .parse::<IpAddr>()
            .is_ok_and(|ip| ip.to_canonical().is_loopback());
    if local {
        "Check that the IRC server and any local VM or tunnel it uses are running."
    } else {
        "Check your network connection and connect to your organisation's private network if required. If you use Cloudflare One (WARP), refresh your Access session and complete any private-app sign-in."
    }
}

fn backoff(attempt: u32) -> u64 {
    2_u64
        .saturating_pow(attempt.saturating_sub(1))
        .min(MAX_RETRY_DELAY_SECS)
}

struct Link {
    read: ReadHalf<BoxStream>,
    write: WriteHalf<BoxStream>,
    session: Session,
    events: EventSink,
    lines: LineBuffer,
    last_input: Instant,
    ping_sent: Option<Instant>,
}

impl Link {
    fn new(stream: BoxStream, session: Session, events: EventSink) -> Self {
        let (read, write) = tokio::io::split(stream);
        Self {
            read,
            write,
            session,
            events,
            lines: LineBuffer::default(),
            last_input: Instant::now(),
            ping_sent: None,
        }
    }

    async fn run(&mut self, commands: &mut UnboundedReceiver<NetCommand>) -> End {
        let start = self.session.start(Utc::now());
        if let Some(end) = self.deliver(start).await {
            return end;
        }
        let mut ticker = time::interval(TICK);
        let mut bytes = [0; READ_BUFFER_SIZE];
        loop {
            let end = tokio::select! {
                read = self.read.read(&mut bytes) => match read {
                    Ok(0) => Some(self.lost("The server closed the connection")),
                    Ok(count) => self.input(&bytes[..count]).await,
                    Err(error) => Some(self.lost(error)),
                },
                command = commands.recv() => self.command(command).await,
                _ = ticker.tick() => self.tick().await,
            };
            if let Some(end) = end {
                return end;
            }
        }
    }

    async fn input(&mut self, bytes: &[u8]) -> Option<End> {
        self.last_input = Instant::now();
        self.ping_sent = None;
        self.lines.extend(bytes);
        loop {
            let line = match self.lines.next_line() {
                Ok(Some(line)) => line,
                Ok(None) => return None,
                Err(error) => return Some(self.lost(error)),
            };
            if let Ok(message) = proto::parse(&line) {
                let output = self.session.receive(message, Utc::now());
                if let Some(end) = self.deliver(output).await {
                    return Some(end);
                }
            }
        }
    }

    async fn command(&mut self, command: Option<NetCommand>) -> Option<End> {
        match command {
            Some(NetCommand::Session(command)) => {
                let output = self.session.command(command, Utc::now());
                self.deliver(output).await
            }
            Some(NetCommand::Connect | NetCommand::RouteChanged) => None,
            None | Some(NetCommand::Shutdown) => {
                let output = self.session.command(
                    Command::Disconnect {
                        network: self.session.network(),
                        reason: "Subspace closed".into(),
                    },
                    Utc::now(),
                );
                let _ = self.deliver(output).await;
                Some(End::Shutdown)
            }
        }
    }

    async fn tick(&mut self) -> Option<End> {
        let now = Utc::now();
        let output = self.session.tick(now);
        if let Some(end) = self.deliver(output).await {
            return Some(end);
        }
        if let Some(sent) = self.ping_sent {
            return (sent.elapsed() > PING_LIMIT)
                .then(|| self.lost("The server stopped responding (ping timeout)"));
        }
        if self.last_input.elapsed() < IDLE_LIMIT {
            return None;
        }
        let ping = Message::new("PING", [format!("subspace-{}", now.timestamp())]);
        self.ping_sent = Some(Instant::now());
        self.deliver(Output {
            send: vec![ping],
            ..Output::default()
        })
        .await
    }

    async fn deliver(&mut self, output: Output) -> Option<End> {
        self.events.extend(output.events);
        self.events.extend_updates(output.updates.now);
        let bytes: Vec<u8> = output.send.iter().flat_map(codec::encode).collect();
        if !bytes.is_empty()
            && let Err(error) = self.write_output(&bytes).await
        {
            self.events.extend(output.unwritten);
            self.events.extend_updates(output.updates.unwritten);
            return Some(self.lost(error));
        }
        self.session.written(&output.written);
        self.events.extend(output.written);
        self.events.extend_updates(output.updates.written);
        output
            .ending
            .map(|ending| match ending {
                Ending::Fatal(error) => End::Fatal(error),
                Ending::Refused(error) => End::Refused(error),
            })
            .or(output.quit.then_some(End::Quit))
    }

    async fn write_output(&mut self, bytes: &[u8]) -> io::Result<()> {
        let write = async {
            self.write.write_all(bytes).await?;
            self.write.flush().await
        };
        time::timeout(WRITE_LIMIT, write)
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "The IRC write timed out"))?
    }

    fn lost(&self, error: impl ToString) -> End {
        End::Lost {
            error: error.to_string(),
            registered: self.session.registered(),
        }
    }
}
