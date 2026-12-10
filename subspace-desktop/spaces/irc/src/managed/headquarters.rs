//! The shared HQ route comes from the signed-in organisation. It can be
//! separate from every fleet server in the selected initiative.

use std::sync::Arc;
use std::time::{Duration, Instant};

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::{Error, HeadquartersServer};
use subspace_client_irc::NetworkConfig;

use crate::hub::Hub;
use crate::initiatives::ORG_HQ;
use subspace_irc_core::endpoint::{Endpoint, comparable_host};
use subspace_irc_core::managed::plan::{Server, same_endpoint};

const REFRESH: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
pub(super) struct Access {
    endpoint: Option<Endpoint>,
    next: Option<Instant>,
    reading: bool,
}

impl Access {
    pub(super) fn include_server(&self, servers: &mut Vec<Server>) {
        if let Some(endpoint) = &self.endpoint
            && !servers
                .iter()
                .any(|server| same_endpoint(&server.endpoint, endpoint))
        {
            servers.push(Server {
                endpoint: endpoint.clone(),
                fleets: Vec::new(),
            });
        }
    }

    pub(super) fn join_on(&self, networks: &mut [NetworkConfig]) {
        if let Some(endpoint) = &self.endpoint
            && let Some(network) = networks
                .iter_mut()
                .find(|network| endpoint.matches(network))
            && !network.channels.iter().any(|entry| {
                entry
                    .split_whitespace()
                    .next()
                    .is_some_and(|name| name.eq_ignore_ascii_case(ORG_HQ))
            })
        {
            network.channels.push(ORG_HQ.into());
        }
    }

    fn begin(&mut self, now: Instant) -> bool {
        if self.reading || self.next.is_some_and(|next| now < next) {
            return false;
        }
        self.reading = true;
        self.next = Some(now + REFRESH);
        true
    }

    fn finish(&mut self, reply: Result<Option<HeadquartersServer>, Error>) -> bool {
        self.reading = false;
        let Ok(server) = reply else {
            return false;
        };
        let endpoint = server
            .map(|server| Endpoint {
                host: comparable_host(&server.host),
                port: server.port,
                tls: true,
            })
            .filter(Endpoint::sendable);
        if endpoint == self.endpoint {
            return false;
        }
        self.endpoint = endpoint;
        true
    }

    pub(super) fn retry_now(&mut self) {
        self.next = None;
    }
}

pub(super) fn read(hub: &mut Hub, now: Instant, cx: &mut Context<Hub>) {
    let Some(binding) = hub
        .managed
        .binding
        .as_ref()
        .filter(|binding| binding.current())
    else {
        return;
    };
    if !hub.managed.headquarters.begin(now) {
        return;
    }
    let epoch = hub.managed.epoch;
    let client = Arc::clone(&binding.client);
    cx.spawn(async move |hub, cx| {
        let reply = cx
            .background_spawn(async move { client.irc_headquarters() })
            .await;
        _ = hub.update(cx, |hub, cx| {
            if hub.managed.epoch != epoch {
                return;
            }
            if hub.managed.headquarters.finish(reply) {
                hub.reconcile(cx);
                cx.notify();
            }
        });
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shared_room_joins_on_its_server_with_or_without_a_fleet() {
        let mut hq_network = crate::fixtures::config();
        hq_network.host = "irc.example.test".into();
        hq_network.port = 6697;
        hq_network.tls = true;
        hq_network.accept_invalid_certs = false;
        let endpoint = Endpoint {
            host: hq_network.host.clone(),
            port: hq_network.port,
            tls: true,
        };
        let access = Access {
            endpoint: Some(endpoint.clone()),
            ..Access::default()
        };
        let mut planned = Vec::new();
        access.include_server(&mut planned);
        access.include_server(&mut planned);
        assert_eq!(planned.len(), 1);
        assert_eq!(&planned[0].endpoint, &endpoint);
        let mut networks = [crate::fixtures::config(), hq_network];
        access.join_on(&mut networks);
        access.join_on(&mut networks);
        assert!(!networks[0].channels.iter().any(|channel| channel == ORG_HQ));
        assert_eq!(
            networks[1]
                .channels
                .iter()
                .filter(|channel| *channel == ORG_HQ)
                .count(),
            1
        );
    }
}
