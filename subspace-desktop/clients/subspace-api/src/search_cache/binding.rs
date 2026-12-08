//! The GPUI binding that reopens retained scopes once the account is ready.

use std::time::Duration;

use gpui_kit::{App, AppContext as _, Global, Task};

use super::{Source, rebind, watching};
use crate::signed_in_generation;

const BIND_RETRY: Duration = Duration::from_secs(5);

#[derive(Default)]
struct BindingTasks(Vec<(Source, Task<()>)>);
impl Global for BindingTasks {}

/// Reopen retained scopes after sign-in, even before the Space is visited.
pub fn start(source: Source, cx: &mut App) {
    let task = cx.spawn(async move |cx| {
        let mut bound = None;
        loop {
            let current = signed_in_generation();
            let ready = cx.update(|cx| crate::native::ready(cx, current));
            if ready && bound != current {
                bound = cx.background_spawn(async move { rebind(source) }).await;
            }
            cx.background_executor().timer(BIND_RETRY).await;
        }
    });
    cx.default_global::<BindingTasks>().0.push((source, task));
    watching::start(cx);
}

pub fn stop(source: Source, cx: &mut App) {
    let tasks = &mut cx.default_global::<BindingTasks>().0;
    tasks.retain(|(active, _)| *active != source);
    if tasks.is_empty() {
        watching::stop(cx);
        super::project_access_changed();
    }
}
