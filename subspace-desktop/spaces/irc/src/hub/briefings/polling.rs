//! Read the fleets that are due and notify only on newly actionable changes.
use super::{Answer, COMMS_TARGET, Hub, Reads, Scope};
use gpui_kit::{AppContext as _, AsyncApp, Context, Task, WeakEntity};
use std::{collections::BTreeMap, time::Instant};
use subspace_api_client::channel_status::{ASK_AGAIN, ChannelUpdate};
use subspace_api_client::{Client, Error};
use subspace_framework::dashboard::notifications::{self, Notice};

pub(crate) fn tick(hub: &mut Hub, cx: &mut Context<Hub>) {
    poll(hub, Client::new, cx);
}

pub(super) fn poll(
    hub: &mut Hub,
    connect: impl FnOnce() -> Result<Client, Error> + Send + 'static,
    cx: &mut Context<Hub>,
) {
    if hub.briefings.expire(Instant::now()) {
        cx.notify();
    }
    if hub.briefings.follows(hub, cx) {
        return;
    }
    let scope = Scope::read(hub, cx);
    if hub.briefings.scope != scope {
        hub.briefings.rebind(scope.clone());
        hub.briefings.restore_receipts(cx);
        cx.notify();
    }
    let Some(scope) = scope else { return };
    let feed = &mut hub.briefings;
    feed.pace.stream.get_or_insert_with(|| listen(cx));
    let fleets = feed.due(Instant::now());
    if feed.fetch.is_some() || fleets.is_empty() {
        return;
    }
    feed.pace.begin(&fleets);
    feed.fetch = Some(cx.spawn(async move |this, cx| {
        let client = cx.background_spawn(async move { connect().ok() }).await;
        let reads = match client {
            Some(client) => read_fleets(&this, &client, (&scope, &fleets), cx).await,
            None => None,
        };
        _ = this.update(cx, |hub, cx| {
            if hub.briefings.scope.as_ref() != Some(&scope) {
                return;
            }
            hub.briefings.fetch = None;
            if Scope::read(hub, cx).as_ref() != Some(&scope) {
                return;
            }
            let news = match reads {
                Some(reads) => hub.briefings.take_in(reads),
                None => hub.briefings.sign_in_ended(Instant::now()),
            };
            if news {
                announce(hub, cx);
                cx.notify();
            }
        });
    }));
}

/// Follows what the API announces for as long as the reader stays the same.
/// While it does not, the fleets are read on a clock.
fn listen(cx: &mut Context<Hub>) -> Task<()> {
    cx.spawn(async move |this, cx| {
        loop {
            let client = cx.background_spawn(async { Client::new() }).await;
            if let Ok(client) = client
                && let Some(mut updates) = client.follow_channel_statuses()
            {
                while let Some(update) = updates.next().await {
                    _ = this.update(cx, |hub, cx| hear(hub, &client, update, cx));
                }
                _ = this.update(cx, |hub, cx| hear(hub, &client, ChannelUpdate::Lost, cx));
            }
            cx.background_executor().timer(ASK_AGAIN).await;
        }
    })
}

pub(super) fn hear(hub: &mut Hub, client: &Client, update: ChannelUpdate, cx: &Context<Hub>) {
    if update == ChannelUpdate::Resumed {
        count(hub, client, cx);
    }
    if !hub.briefings.hear(update, Instant::now()) {
        return;
    }
    let client = client.clone();
    let read = cx.background_spawn(async move { client.announced_fleets() });
    hub.briefings.pace.roles = Some(cx.spawn(async move |this, cx| {
        // Without an answer every fleet stays on the clock.
        let operated = read.await.unwrap_or_default();
        _ = this.update(cx, |hub, _| hub.briefings.pace.operated = operated);
    }));
}

/// A request that comes from the tracker is announced when its officer next
/// renews the status, which one that has stopped does not do. So each stream
/// that resumes has the requests counted, in one call for all fleets.
fn count(hub: &mut Hub, client: &Client, cx: &Context<Hub>) {
    let client = client.clone();
    let read = cx.background_spawn(async move { client.channel_request_counts() });
    hub.briefings.pace.counts = Some(cx.spawn(async move |this, cx| {
        let counts = read.await;
        _ = this.update(cx, |hub, _| match counts {
            Ok(counts) => hub.briefings.compare(&counts),
            Err(_) => hub.briefings.source_changed(),
        });
    }));
}

/// None when the sign-in has ended, and then also for the fleets already read.
async fn read_fleets(
    this: &WeakEntity<Hub>,
    client: &Client,
    (scope, fleets): (&Scope, &[String]),
    cx: &mut AsyncApp,
) -> Option<Reads> {
    let mut result = BTreeMap::new();
    for fleet in fleets {
        let reader = client.clone();
        let id = fleet.clone();
        let read = cx
            .background_spawn(async move { reader.channel_statuses(&id) })
            .await;
        if client.account_changed() || matches!(read, Err(Error::SignInNeeded)) {
            return None;
        }
        // Honour refusals immediately, but announce successful reads together.
        if let Err(error) = &read {
            _ = this.update(cx, |hub, cx| {
                if hub.briefings.scope.as_ref() == Some(scope)
                    && hub.briefings.evict_refused(fleet, error)
                {
                    cx.notify();
                }
            });
        }
        // The others may take long, and this one ages meanwhile.
        result.insert(fleet.clone(), Answer::now(read));
    }
    Some(result)
}

fn announce(hub: &mut Hub, cx: &mut Context<Hub>) {
    let changed = hub.briefings.record_delivery();
    hub.briefings.save_receipts(cx);
    if changed {
        notify_comms(cx);
    }
}

fn notify_comms(cx: &mut Context<Hub>) {
    // Only transcript alerts target a buffer. A live request belongs
    // in Comms even if its ship has no open conversation.
    let notice = Notice::described(
        "Action requested".to_owned(),
        "Open Comms to review.".to_owned(),
    );
    notifications::request(crate::ID, COMMS_TARGET, notice, cx);
}
