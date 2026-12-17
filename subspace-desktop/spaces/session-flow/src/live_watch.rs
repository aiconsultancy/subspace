//! Single-`Feed` live activity SSE watch via `FleetApi::watch_activity` and
//! `ActivityJoin`, supporting both officer subjects (`?agent=`) and crew
//! subjects (`?crew={ship}/{member}`), backoff retries, and polling fallback.

use std::time::Duration;

use gpui_kit::{AppContext as _, Context, Entity, Task};
use subspace_client_fleet::activity::{ActivityJoin, AgentActivity, Fetch, activity_subject};
use subspace_client_fleet::{ActivityWatch, Error, FleetAccess, FleetApi, FleetClient};

use crate::SessionFlow;
use crate::live::now_epoch_ms;
use crate::live_activity::merge_live_activity;
use crate::live_state::{handle_auth_refusal, has_live_access, is_auth_denied};

const POLL_INTERVAL: Duration = Duration::from_secs(5);

pub(crate) struct LiveActivityWatch {
    pub fleet_id: String,
    pub access: FleetAccess,
    pub agent_id: String,
    pub member: Option<String>,
    pub subject: String,
    pub join: ActivityJoin,
    pub _watch: ActivityWatch,
    pub fetch: Option<Task<()>>,
    pub retry: Option<Task<()>>,
    pub _poll: Task<()>,
}

/// Ensure the single-`Feed` activity watch tracks `(fleet_id, agent_id, member)`.
pub(crate) fn ensure_watch(
    board: &mut SessionFlow,
    fleet_id: &str,
    agent_id: &str,
    member: Option<&str>,
    cx: &mut Context<SessionFlow>,
) {
    let Some(api) = board.live.api.clone() else {
        return;
    };
    let Ok((_, access)) = ({
        let fleets = api.read(cx);
        if is_auth_denied(&fleets.state(fleet_id)) {
            board.live.activity_watch = None;
            return;
        }
        fleets.client_with_access(fleet_id)
    }) else {
        board.live.activity_watch = None;
        return;
    };
    if !board.live.matches_access(fleet_id, &access) {
        board.live.activity_watch = None;
        return;
    }
    let subject = activity_subject(agent_id, member);
    if let Some(watch) = &board.live.activity_watch
        && watch.fleet_id == fleet_id
        && watch.access == access
        && watch.subject == subject
    {
        return;
    }
    let watch_handle = api.update(cx, |fleets, cx| {
        fleets.watch_activity(fleet_id, &subject, cx)
    });
    board.live.activity_watch = Some(LiveActivityWatch {
        fleet_id: fleet_id.to_owned(),
        access,
        agent_id: agent_id.to_owned(),
        member: member.map(str::to_owned),
        subject,
        join: ActivityJoin::new(),
        _watch: watch_handle,
        fetch: None,
        retry: None,
        _poll: spawn_poll(cx),
    });
    sync_watch(board, &api, cx);
}

/// Absorb new `agent-activity` SSE frames from `api` and start a snapshot fetch
/// if `ActivityJoin` requests one.
pub(crate) fn sync_watch(
    board: &mut SessionFlow,
    api: &Entity<FleetApi>,
    cx: &mut Context<SessionFlow>,
) {
    let (access_ok, client_opt, state, news) = {
        let Some(watch) = board.live.activity_watch.as_ref() else {
            return;
        };
        let fleets = api.read(cx);
        let state = fleets.state(&watch.fleet_id);
        let client_access = (!is_auth_denied(&state))
            .then(|| fleets.client_with_access(&watch.fleet_id).ok())
            .flatten();
        let access_ok = board.live.matches_access(&watch.fleet_id, &watch.access)
            && client_access
                .as_ref()
                .is_some_and(|(_, current)| *current == watch.access);
        let news = fleets.activity_news(&watch.fleet_id, &watch.subject, watch.join.next());
        let client = client_access.map(|(client, _)| client);
        (access_ok, client, state, news)
    };
    if !access_ok {
        board.live.activity_watch = None;
        return;
    }
    let Some(watch) = board.live.activity_watch.as_mut() else {
        return;
    };
    watch.join.set_fleet_state(&state);
    let absorbed = news.is_some_and(|item| watch.join.absorb(item));
    if absorbed {
        apply_activity(board, cx);
    }
    if let Some(client) = client_opt
        && let Some(watch) = board.live.activity_watch.as_mut()
        && let Ok((_, fetch_access)) = api.read(cx).client_with_access(&watch.fleet_id)
        && fetch_access == watch.access
        && watch.join.start_fetch()
    {
        start_snapshot_fetch(watch, client, fetch_access, cx);
    }
}

struct ActivityFetchTarget {
    fleet_id: String,
    access: FleetAccess,
    subject: String,
}

fn start_snapshot_fetch(
    watch: &mut LiveActivityWatch,
    client: FleetClient,
    access: FleetAccess,
    cx: &mut Context<SessionFlow>,
) {
    let target = ActivityFetchTarget {
        fleet_id: watch.fleet_id.clone(),
        access,
        subject: watch.subject.clone(),
    };
    let agent_id = watch.agent_id.clone();
    let member = watch.member.clone();
    watch.fetch = Some(cx.spawn(async move |weak, cx| {
        let result = cx
            .background_spawn(async move {
                match member.as_deref() {
                    Some(member) => client.crew_activity(&agent_id, member, None),
                    None => client.activity(&agent_id, None),
                }
            })
            .await;
        _ = weak.update(cx, |this, cx| {
            finish_fetch(this, target, result, cx);
        });
    }));
}

fn finish_fetch(
    board: &mut SessionFlow,
    target: ActivityFetchTarget,
    result: Result<AgentActivity, Error>,
    cx: &mut Context<SessionFlow>,
) {
    if !has_live_access(board, &target.fleet_id, &target.access, cx) {
        board.live.activity_watch = None;
        return;
    }
    let Some(watch) = board.live.activity_watch.as_mut() else {
        return;
    };
    if watch.fleet_id != target.fleet_id
        || watch.access != target.access
        || watch.subject != target.subject
    {
        return;
    }
    if let Err(Error::TokenRefused | Error::Forbidden) = &result {
        let name = board
            .live
            .data
            .as_ref()
            .map(|fleet| fleet.fleet_name.clone())
            .unwrap_or_else(|| target.fleet_id.clone());
        handle_auth_refusal(
            board,
            (&target.fleet_id, &name, "Fleet API refused credentials."),
            target.access,
            cx,
        );
        cx.notify();
        return;
    }
    watch.join.finish_fetch(result);
    watch.fetch = None;
    let wanted = watch.join.fetch() == Fetch::Wanted;
    watch.retry = watch.join.retry_in().map(|wait| spawn_retry(wait, cx));
    apply_activity(board, cx);
    if wanted && let Some(api) = board.live.api.clone() {
        sync_watch(board, &api, cx);
    }
    cx.notify();
}

fn apply_activity(board: &mut SessionFlow, cx: &mut Context<SessionFlow>) {
    let Some(watch) = &board.live.activity_watch else {
        return;
    };
    let Some(activity) = watch.join.activity() else {
        return;
    };
    let Some(fleet) = board.live.data.as_mut() else {
        return;
    };
    if merge_live_activity(fleet, activity, now_epoch_ms()) {
        board.canvases.graph.flow.update(cx, |_, cx| cx.notify());
        board
            .canvases
            .subagents
            .flow
            .update(cx, |_, cx| cx.notify());
    }
}

fn spawn_retry(wait: Duration, cx: &mut Context<SessionFlow>) -> Task<()> {
    cx.spawn(async move |weak, cx| {
        cx.background_executor().timer(wait).await;
        _ = weak.update(cx, |board, cx| {
            let Some(watch) = board.live.activity_watch.as_mut() else {
                return;
            };
            watch.retry = None;
            if watch.join.retry()
                && let Some(api) = board.live.api.clone()
            {
                sync_watch(board, &api, cx);
            }
        });
    })
}

fn spawn_poll(cx: &mut Context<SessionFlow>) -> Task<()> {
    cx.spawn(async move |weak, cx| {
        loop {
            cx.background_executor().timer(POLL_INTERVAL).await;
            let keep = weak.update(cx, |board, cx| {
                let Some(watch) = board.live.activity_watch.as_mut() else {
                    return false;
                };
                if !watch.join.live() {
                    watch.join.refresh();
                    if let Some(api) = board.live.api.clone() {
                        sync_watch(board, &api, cx);
                    }
                }
                true
            });
            if !matches_ok_true(keep) {
                return;
            }
        }
    })
}

fn matches_ok_true(result: gpui_kit::Result<bool>) -> bool {
    match result {
        Ok(true) => true,
        Ok(false) | Err(_) => false,
    }
}
