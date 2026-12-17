//! Refresh once per selected fleet and notify only on newly actionable changes.
use super::{COMMS_TARGET, Hub, Scope, alert};
use gpui_kit::{AppContext as _, Context};
use std::{
    collections::{BTreeMap, HashSet},
    time::Instant,
};
use subspace_api_client::Client;
use subspace_framework::dashboard::notifications::{self, Notice};

pub(crate) fn tick(hub: &mut Hub, cx: &mut Context<Hub>) {
    if hub.briefings.expire(Instant::now()) {
        cx.notify();
    }
    if hub.briefings.follows(hub, cx) {
        return;
    }
    let scope = Scope::read(hub, cx);
    if hub.briefings.scope != scope {
        hub.briefings.rebind(scope.clone());
        cx.notify();
    }
    let Some(scope) = scope else { return };
    let feed = &mut hub.briefings;
    if feed.fetch.is_some() {
        return;
    }
    let fleets = scope.fleets.clone();
    feed.fetch = Some(cx.spawn(async move |this, cx| {
        let result = cx
            .background_spawn(async move {
                let client = Client::new().ok()?;
                let results = fleets
                    .into_iter()
                    .map(|fleet| {
                        let values = client.channel_statuses(&fleet);
                        (fleet, values)
                    })
                    .collect::<BTreeMap<_, _>>();
                (!client.account_changed()).then_some(results)
            })
            .await
            .unwrap_or_default();
        _ = this.update(cx, |hub, cx| {
            if hub.briefings.scope.as_ref() != Some(&scope) {
                return;
            }
            hub.briefings.fetch = None;
            if Scope::read(hub, cx).as_ref() != Some(&scope) {
                return;
            }
            if hub.briefings.apply(result) {
                announce(hub, cx);
                cx.notify();
            }
        });
    }));
}

fn announce(hub: &mut Hub, cx: &mut Context<Hub>) {
    let active: HashSet<_> = hub
        .requests(cx)
        .into_iter()
        .map(|(f, a)| alert(f, a))
        .collect();
    let changed = !active.is_subset(&hub.briefings.announced);
    hub.briefings.announced = active;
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
