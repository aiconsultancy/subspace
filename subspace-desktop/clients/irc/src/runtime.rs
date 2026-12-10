//! The background runtime that owns every network connection.
//!
//! Contract for owners: [`Runtime::start`] once, [`Runtime::send`] commands,
//! and [`Runtime::drain`] events (in order) from a UI timer. Dropping the
//! last clone disconnects every network and stops the runtime thread.

use std::collections::BTreeMap;
use std::time::Duration;

use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::task::JoinHandle;

use crate::model::{Command, Event, NetworkConfig, NetworkId, Update};
use crate::network::{self, EventSink, NetCommand};

const THREAD_NAME: &str = "subspace-irc";
const WORKER_THREADS: usize = 2;
/// How long networks get to send `QUIT` when the runtime stops.
const SHUTDOWN_GRACE: Duration = Duration::from_secs(2);

#[derive(Clone)]
pub struct Runtime {
    commands: UnboundedSender<Command>,
    events: EventSink,
}

impl Runtime {
    pub fn start() -> Self {
        let (commands, receiver) = mpsc::unbounded_channel();
        let events = EventSink::default();
        let sink = events.clone();
        // Without the thread, commands are dropped and no events arrive.
        let _ = std::thread::Builder::new()
            .name(THREAD_NAME.to_string())
            .spawn(move || run_thread(receiver, sink));
        Self { commands, events }
    }

    pub fn send(&self, command: Command) {
        self.try_send(command);
    }

    /// Whether the command reached the runtime queue.
    pub fn try_send(&self, command: Command) -> bool {
        self.commands.send(command).is_ok()
    }

    /// Every event reported since the last drain, oldest first. Reaction
    /// updates are dropped: an owner that reads reactions calls
    /// [`Runtime::drain_updates`] instead, never both.
    pub fn drain(&self) -> Vec<Event> {
        self.drain_updates()
            .into_iter()
            .filter_map(network::into_event)
            .collect()
    }

    /// Every event and reaction update reported since the last drain,
    /// oldest first, in one order.
    pub fn drain_updates(&self) -> Vec<Update> {
        self.drain_updates_with_generation()
            .into_iter()
            .map(|(_, update)| update)
            .collect()
    }

    /// Drain updates with the owner's generation for the producing network.
    pub fn drain_updates_with_generation(&self) -> Vec<(Option<u64>, Update)> {
        self.events
            .0
            .lock()
            .map(|mut updates| {
                updates
                    .drain(..)
                    .map(|queued| (queued.generation, queued.update))
                    .collect()
            })
            .unwrap_or_default()
    }
}

fn run_thread(commands: UnboundedReceiver<Command>, events: EventSink) {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(WORKER_THREADS)
        .thread_name(THREAD_NAME)
        .enable_all()
        .build();
    if let Ok(runtime) = runtime {
        runtime.block_on(manage(commands, events));
        runtime.shutdown_timeout(SHUTDOWN_GRACE);
    }
}

struct Handle {
    config: NetworkConfig,
    commands: UnboundedSender<NetCommand>,
    task: JoinHandle<()>,
    /// The route the network's next dial takes.
    route: network::SharedRoute,
}

/// Routes commands to network tasks until every `Runtime` clone is gone.
async fn manage(mut commands: UnboundedReceiver<Command>, events: EventSink) {
    let mut networks = BTreeMap::new();
    while let Some(command) = commands.recv().await {
        route(&mut networks, command, &events);
    }
    let tasks: Vec<JoinHandle<()>> = networks.into_values().map(stop).collect();
    for task in tasks {
        let _ = tokio::time::timeout(SHUTDOWN_GRACE, task).await;
    }
}

fn route(networks: &mut BTreeMap<NetworkId, Handle>, command: Command, events: &EventSink) {
    match command {
        Command::Configure(configs) => configure(networks, configs, events),
        command => forward(networks, command, events),
    }
}

/// Hands `command` to its network. Sends and reactions that no network takes
/// get a refusal so the caller can recover.
fn forward(networks: &BTreeMap<NetworkId, Handle>, command: Command, events: &EventSink) {
    let handle = command.network().and_then(|network| networks.get(network));
    let command = match command {
        Command::Connect(_) => NetCommand::Connect,
        command => NetCommand::Session(command),
    };
    let unsent = match handle {
        Some(handle) => handle.commands.send(command).err().map(|error| error.0),
        None => Some(command),
    };
    if let Some(NetCommand::Session(command)) = unsent {
        events.extend_updates(network::refuse_unrouted(&command));
    }
}

/// Keeps unchanged networks connected, restarts changed ones, stops removed
/// ones and starts new ones. A network whose route alone changed keeps its
/// link; its next dial takes the new route, and one that failed or is
/// waiting to retry dials at once.
fn configure(
    networks: &mut BTreeMap<NetworkId, Handle>,
    configs: Vec<NetworkConfig>,
    events: &EventSink,
) {
    let wanted: BTreeMap<NetworkId, NetworkConfig> = configs
        .into_iter()
        .map(|config| (config.id.clone(), config))
        .collect();
    for (id, handle) in networks.iter_mut() {
        if let Some(config) = wanted
            .get(id)
            .filter(|config| same_but_route(config, &handle.config))
        {
            // The owner's value replaces the old one even when equal, so a
            // route rebuilt after a refusal is tried afresh.
            network::set_route(&handle.route, config.route.clone());
            if config.route != handle.config.route {
                handle.config.route = config.route.clone();
                let _ = handle.commands.send(NetCommand::RouteChanged);
            }
        }
    }
    let stale: Vec<NetworkId> = networks
        .iter()
        .filter(|(id, handle)| wanted.get(*id) != Some(&handle.config))
        .map(|(id, _)| id.clone())
        .collect();
    stale
        .iter()
        .filter_map(|id| networks.remove(id))
        .for_each(|handle| {
            stop(handle);
        });
    wanted
        .into_iter()
        .filter(|(id, _)| !networks.contains_key(id))
        .collect::<Vec<_>>()
        .into_iter()
        .for_each(|(id, config)| {
            networks.insert(id, spawn(config, events));
        });
}

fn same_but_route(a: &NetworkConfig, b: &NetworkConfig) -> bool {
    let route = subspace_client_route::Route::Direct;
    NetworkConfig {
        route: route.clone(),
        ..a.clone()
    } == NetworkConfig { route, ..b.clone() }
}

fn spawn(config: NetworkConfig, events: &EventSink) -> Handle {
    let (commands, receiver) = mpsc::unbounded_channel();
    let route = network::SharedRoute::default();
    network::set_route(&route, config.route.clone());
    let task = tokio::spawn(network::run(
        config.clone(),
        receiver,
        EventSink(events.0.clone(), Some(config.generation)),
        route.clone(),
    ));
    Handle {
        config,
        commands,
        task,
        route,
    }
}

fn stop(handle: Handle) -> JoinHandle<()> {
    let _ = handle.commands.send(NetCommand::Shutdown);
    handle.task
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::{Runtime, forward};
    use crate::model::{
        BufferKey, Command, Event, NetworkId, ReactionError, SendResult, Target, Update,
    };
    use crate::network::EventSink;

    #[test]
    fn network_generation_is_available_without_changing_the_ordinary_drain() {
        let events = EventSink::default();
        let (commands, _receiver) = tokio::sync::mpsc::unbounded_channel();
        let runtime = Runtime {
            commands,
            events: events.clone(),
        };
        let scoped = EventSink(events.0.clone(), Some(42));
        let event = Event::Joined {
            buffer: BufferKey {
                network: NetworkId("local".into()),
                target: Target::Channel("#test".into()),
            },
        };
        scoped.extend([event.clone()]);
        assert_eq!(
            runtime.drain_updates_with_generation(),
            [(Some(42), Update::Event(event.clone()))]
        );
        scoped.extend([event.clone()]);
        assert_eq!(runtime.drain_updates(), [Update::Event(event)]);
    }

    #[test]
    fn a_reaction_no_network_takes_is_refused() {
        let events = EventSink::default();
        let buffer = BufferKey {
            network: NetworkId("gone".into()),
            target: Target::Channel("#c".into()),
        };
        let react = Command::Unreact {
            buffer: buffer.clone(),
            msgid: "m1".into(),
            reaction: "👍".into(),
        };
        forward(&BTreeMap::new(), react, &events);
        forward(
            &BTreeMap::new(),
            Command::Connect(buffer.network.clone()),
            &events,
        );
        let reported: Vec<Update> = events
            .0
            .lock()
            .unwrap()
            .drain(..)
            .map(|queued| queued.update)
            .collect();
        assert_eq!(
            reported,
            [Update::ReactionRefused {
                buffer,
                msgid: "m1".into(),
                error: ReactionError::NotConnected,
            }]
        );
    }

    #[test]
    fn an_attachment_send_no_network_takes_is_refused() {
        let events = EventSink::default();
        let buffer = BufferKey {
            network: NetworkId("gone".into()),
            target: Target::Channel("#c".into()),
        };
        forward(
            &BTreeMap::new(),
            Command::SendAllTogether {
                buffer: buffer.clone(),
                id: 1,
                lines: vec!["Attachment reference".into()],
                reply_to: Some("m1".into()),
            },
            &events,
        );
        assert_eq!(
            events.events(),
            [Event::Sent {
                buffer,
                id: 1,
                result: SendResult::Refused("This IRC network is no longer available.".into()),
            }]
        );
    }

    #[tokio::test]
    async fn a_new_route_keeps_the_link_and_takes_effect_at_the_next_dial() {
        use subspace_client_route::{PrivateCa, Route, Socks5};
        use subspace_proxy_fixture::{Answer, Requests, socks5_proxy, tls_destination};
        const LIMIT: std::time::Duration = std::time::Duration::from_secs(5);

        let destination = tls_destination("irc.example.invalid", None).await;
        let ca = PrivateCa::new(&destination.ca_pem, &destination.ca_fingerprint).unwrap();
        let answer = Answer::Credentials("tsnet", "proxy-password-for-tests");
        let (first, second) = (Requests::default(), Requests::default());
        let route = |address| Route::Socks5 {
            proxy: Socks5::new(address, "tsnet", "proxy-password-for-tests").unwrap(),
            ca: Some(ca.clone()),
        };
        let first_route = route(socks5_proxy(destination.address, answer, first.clone()).await);
        let second_route = route(socks5_proxy(destination.address, answer, second.clone()).await);
        let mut config: crate::NetworkConfig = serde_json::from_value(serde_json::json!({
            "id": "private", "host": "irc.example.invalid", "nickname": "ada"
        }))
        .unwrap();
        config.route = first_route;
        let events = EventSink::default();
        let mut networks = BTreeMap::new();
        super::configure(&mut networks, vec![config.clone()], &events);
        tokio::time::timeout(LIMIT, destination.wait_for_handshakes(1))
            .await
            .unwrap();
        let task = networks[&config.id].task.id();

        config.route = second_route.clone();
        super::configure(&mut networks, vec![config.clone()], &events);
        let handle = &networks[&config.id];
        assert_eq!(handle.task.id(), task, "the link was not restarted");
        assert!(!handle.task.is_finished());
        assert_eq!(*handle.route.lock().unwrap(), second_route);
        assert!(second.lock().unwrap().is_empty());

        forward(
            &networks,
            Command::Disconnect {
                network: config.id.clone(),
                reason: "test".into(),
            },
            &events,
        );
        forward(&networks, Command::Connect(config.id.clone()), &events);
        tokio::time::timeout(LIMIT, destination.wait_for_handshakes(2))
            .await
            .unwrap();
        assert_eq!(first.lock().unwrap().len(), 1);
        assert_eq!(second.lock().unwrap().len(), 1);

        config.nickname = "grace".into();
        super::configure(&mut networks, vec![config.clone()], &events);
        assert_ne!(
            networks[&config.id].task.id(),
            task,
            "other changes restart it"
        );
    }

    #[tokio::test]
    async fn a_new_route_wakes_a_network_that_failed_on_the_old_one() {
        use crate::model::ConnectionStatus;
        use subspace_client_route::{PrivateCa, Route, Socks5};
        use subspace_proxy_fixture::{Answer, Requests, socks5_proxy, tls_destination};
        const LIMIT: std::time::Duration = std::time::Duration::from_secs(5);

        let destination = tls_destination("irc.example.invalid", None).await;
        let ca = PrivateCa::new(&destination.ca_pem, &destination.ca_fingerprint).unwrap();
        let requests = Requests::default();
        let address = socks5_proxy(
            destination.address,
            Answer::Credentials("tsnet", "proxy-password-for-tests"),
            requests.clone(),
        )
        .await;
        let route = |password| Route::Socks5 {
            proxy: Socks5::new(address, "tsnet", password).unwrap(),
            ca: Some(ca.clone()),
        };
        let mut config: crate::NetworkConfig = serde_json::from_value(serde_json::json!({
            "id": "private", "host": "irc.example.invalid", "nickname": "ada"
        }))
        .unwrap();
        config.route = route("refused-password");
        let events = EventSink::default();
        let mut networks = BTreeMap::new();
        super::configure(&mut networks, vec![config.clone()], &events);
        let reached =
            |wanted: fn(&ConnectionStatus) -> bool| {
                let events = events.clone();
                async move {
                    while !events.events().iter().any(
                        |event| matches!(event, Event::Status { status, .. } if wanted(status)),
                    ) {
                        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                    }
                }
            };
        tokio::time::timeout(
            LIMIT,
            reached(|status| matches!(status, ConnectionStatus::Failed { .. })),
        )
        .await
        .expect("the refused route fails without retrying");
        assert!(requests.lock().unwrap().is_empty());

        config.route = route("proxy-password-for-tests");
        super::configure(&mut networks, vec![config.clone()], &events);
        tokio::time::timeout(
            LIMIT,
            reached(|status| matches!(status, ConnectionStatus::Registering)),
        )
        .await
        .expect("the new route is dialled with no Connect command");
        assert_eq!(requests.lock().unwrap().len(), 1);
    }
}
