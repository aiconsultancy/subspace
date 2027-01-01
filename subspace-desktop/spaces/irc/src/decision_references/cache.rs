//! Bound preloads and deduplicate concurrent reads within the current account.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use gpui_kit::{AppContext as _, Context};
use subspace_api_client::Error;
use subspace_api_client::reference_cards::DecisionCard;

use super::read_previews;
use crate::hub::Hub;

const REFRESH_INTERVAL: Duration = Duration::from_secs(30);
const MAX_CARDS: usize = 256;
const PRELOAD_CONCURRENCY: usize = 6;

#[derive(Default)]
pub(super) struct Cards {
    held: HashMap<String, Card>,
    /// What the rows of this frame show, to be asked for together.
    wanted: Vec<String>,
}

struct Card {
    requested: Instant,
    pending: bool,
    preview: Option<DecisionCard>,
}

pub(super) enum State<'a> {
    Loaded(&'a DecisionCard),
    Loading,
    Unavailable,
}

impl Cards {
    pub(super) fn state(&self, identifier: &str) -> Option<State<'_>> {
        let card = self.held.get(identifier)?;
        Some(match &card.preview {
            Some(loaded) => State::Loaded(loaded),
            None if card.pending => State::Loading,
            None => State::Unavailable,
        })
    }

    fn start(&mut self, identifier: &str, now: Instant) -> bool {
        if let Some(card) = self.held.get_mut(identifier) {
            if card.pending || now.duration_since(card.requested) < REFRESH_INTERVAL {
                return false;
            }
            card.pending = true;
            card.requested = now;
            return true;
        }
        if self.held.len() >= MAX_CARDS {
            let Some(oldest) = self
                .held
                .iter()
                .filter(|(_, card)| !card.pending)
                .min_by_key(|(_, card)| card.requested)
                .map(|(key, _)| key.clone())
            else {
                return false;
            };
            self.held.remove(&oldest);
        }
        self.held.insert(
            identifier.to_owned(),
            Card {
                requested: now,
                pending: true,
                preview: None,
            },
        );
        true
    }

    fn finish(&mut self, key: &str, result: Result<DecisionCard, Error>) {
        let Some(card) = self.held.get_mut(key) else {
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
    let wanted = &mut hub.decision_support.cards.wanted;
    let first = wanted.is_empty();
    wanted.extend(keys);
    if first && !wanted.is_empty() {
        let hub = cx.weak_entity();
        cx.defer(move |cx| _ = hub.update(cx, preload));
    }
}

fn preload(hub: &mut Hub, cx: &mut Context<Hub>) {
    let support = &mut hub.decision_support;
    let wanted = std::mem::take(&mut support.cards.wanted);
    let slots = if support.reader().is_some_and(|(_, reader)| reader.cards) {
        usize::MAX
    } else {
        let pending = support.cards.held.values().filter(|card| card.pending);
        PRELOAD_CONCURRENCY.saturating_sub(pending.count())
    };
    read(hub, wanted, slots, cx);
}

pub(super) fn read(
    hub: &mut Hub,
    keys: impl IntoIterator<Item = String>,
    slots: usize,
    cx: &mut Context<Hub>,
) {
    let support = &mut hub.decision_support;
    let Some((client, reader)) = support.reader() else {
        return;
    };
    let client = client.clone();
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
    let keys: Vec<_> = keys
        .into_iter()
        .filter(|id| support.cards.start(id, now))
        .take(slots)
        .collect();
    for keys in keys.chunks(if reader.cards { usize::MAX } else { 1 }) {
        let (client, keys) = (client.clone(), keys.to_vec());
        cx.spawn(async move |hub, cx| {
            let (request_client, asked) = (client.clone(), keys.clone());
            let results = cx
                .background_spawn(
                    async move { read_previews(&request_client, &asked, reader.cards) },
                )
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
                for (key, result) in keys.iter().zip(results) {
                    support.cards.finish(key, result);
                }
                cx.notify();
            });
        })
        .detach();
    }
}
