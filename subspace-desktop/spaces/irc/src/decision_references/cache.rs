//! Bound preloads and deduplicate concurrent reads within the current account.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::Error;

use super::{Loaded, read_preview};
use crate::hub::Hub;

const REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const MAX_CARDS: usize = 256;
const PRELOAD_CONCURRENCY: usize = 6;

#[derive(Default)]
pub(super) struct Cards(HashMap<String, Card>);

struct Card {
    requested: Instant,
    pending: bool,
    preview: Option<Loaded>,
}

pub(super) enum State<'a> {
    Loaded(&'a Loaded),
    Loading,
    Unavailable,
}

impl Cards {
    pub(super) fn state(&self, identifier: &str) -> Option<State<'_>> {
        let card = self.0.get(identifier)?;
        Some(match &card.preview {
            Some(loaded) => State::Loaded(loaded),
            None if card.pending => State::Loading,
            None => State::Unavailable,
        })
    }

    fn start(&mut self, identifier: &str, now: Instant) -> bool {
        if let Some(card) = self.0.get_mut(identifier) {
            if card.pending || now.duration_since(card.requested) < REFRESH_INTERVAL {
                return false;
            }
            card.pending = true;
            card.requested = now;
            return true;
        }
        if self.0.len() >= MAX_CARDS {
            let Some(oldest) = self
                .0
                .iter()
                .filter(|(_, card)| !card.pending)
                .min_by_key(|(_, card)| card.requested)
                .map(|(key, _)| key.clone())
            else {
                return false;
            };
            self.0.remove(&oldest);
        }
        self.0.insert(
            identifier.to_owned(),
            Card {
                requested: now,
                pending: true,
                preview: None,
            },
        );
        true
    }

    fn finish(&mut self, key: &str, result: Result<Loaded, Error>) {
        let Some(card) = self.0.get_mut(key) else {
            return;
        };
        card.pending = false;
        card.requested = Instant::now();
        // Retain a card on a temporary transport failure. A refusal drops it.
        match result {
            Ok(preview) => card.preview = Some(preview),
            Err(error) if error.is_unreachable() => {}
            Err(_) => card.preview = None,
        }
    }
}

pub(crate) fn want(hub: &mut Hub, keys: Vec<String>, cx: &mut Context<Hub>) {
    let pending = hub
        .decision_support
        .cards
        .0
        .values()
        .filter(|card| card.pending)
        .count();
    read(hub, keys, PRELOAD_CONCURRENCY.saturating_sub(pending), cx);
}

pub(super) fn read(
    hub: &mut Hub,
    keys: impl IntoIterator<Item = String>,
    slots: usize,
    cx: &mut Context<Hub>,
) {
    let support = &mut hub.decision_support;
    let Some(client) = support.client().cloned() else {
        return;
    };
    let Some(scope) = support
        .observed
        .as_ref()
        .map(|observation| observation.checked)
    else {
        return;
    };
    let now = Instant::now();
    // Only mark reads that can start. Hovering a later card can request it
    // immediately while earlier background requests are still in flight.
    for key in keys
        .into_iter()
        .filter(|id| support.cards.start(id, now))
        .take(slots)
    {
        let client = client.clone();
        cx.spawn(async move |hub, cx| {
            let (request_client, identifier) = (client.clone(), key.clone());
            let result = cx
                .background_spawn(async move { read_preview(&request_client, &identifier) })
                .await;
            _ = hub.update(cx, |hub, cx| {
                let support = &mut hub.decision_support;
                if client.account_changed()
                    || support
                        .observed
                        .as_ref()
                        .is_none_or(|current| current.checked != scope)
                {
                    return;
                }
                support.cards.finish(&key, result);
                cx.notify();
            });
        })
        .detach();
    }
}
