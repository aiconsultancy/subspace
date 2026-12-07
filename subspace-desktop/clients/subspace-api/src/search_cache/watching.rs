//! Keep the access stream and catalogue current while any tracker Space runs.

use std::time::Duration;

use gpui_kit::{App, Global, Task};

use crate::{Backend, backend, hub::Hub, signed_in_generation};

const ACCESS_WATCH_INTERVAL: Duration = Duration::from_millis(250);

#[derive(Default)]
struct AccessWatch(Option<Task<()>>);
impl Global for AccessWatch {}

pub(super) fn start(cx: &mut App) {
    if backend() != Backend::Subspace || cx.default_global::<AccessWatch>().0.is_some() {
        return;
    }
    let task = cx.spawn(async move |cx| {
        let mut held = None;
        let mut seen = super::access_revision();
        loop {
            let ready = cx.update(|cx| crate::native::ready(cx, signed_in_generation()));
            held = follow(held, ready);
            let revision = super::access_revision();
            if revision != seen {
                seen = revision;
                cx.update(crate::initiatives::discard_initiatives);
            }
            cx.background_executor().timer(ACCESS_WATCH_INTERVAL).await;
        }
    });
    cx.default_global::<AccessWatch>().0 = Some(task);
}

pub(super) fn stop(cx: &mut App) {
    if let Some(watch) = cx.try_global::<AccessWatch>()
        && watch.0.is_some()
    {
        cx.remove_global::<AccessWatch>();
    }
}

fn follow(held: Option<Hub>, ready: bool) -> Option<Hub> {
    if let Some(hub) = held {
        if hub.is_running() && !hub.account_changed() {
            return Some(hub);
        }
        // If Issues stopped the shared hub, it could have missed an event.
        // Clear the other views before using its replacement stream.
        hub.stop();
        super::project_access_changed();
    }
    if ready { Hub::start().ok() } else { None }
}
