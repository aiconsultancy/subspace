//! Apply changes between bounded roster snapshots to a full-detail context.

use std::borrow::Cow;
use std::cmp::Ordering;

use subspace_client_fleet::model::{CrewContext, CrewMember, Git, PullRequest, Task};

use super::preview::{PartialFields, overlay_text};
use super::roster::{same_checkout, task_revision};
use crate::markup::PrRef;

macro_rules! overlay {
    ($shown:ident, $old:ident, $new:ident; $($field:ident),+ $(,)?) => {{$(
        if $old.$field != $new.$field {
            $shown.$field.clone_from(&$new.$field);
        }
    )+}};
}

pub(super) fn overlay_facts(
    shown: &mut Cow<'_, CrewMember>,
    old: Option<&CrewContext>,
    new: &CrewContext,
) -> PartialFields {
    let index = shown
        .contexts
        .iter()
        .position(|context| context.project == new.project);
    let held = index.map(|index| &shown.contexts[index]);
    let fetched = held.and_then(|context| context.current.as_ref());
    let start = old.and_then(|old| old.current.as_ref());
    let feed = new.current.as_ref();
    let change = TaskChange::between(fetched, start, feed);
    let (git_changed, pr_changed) = checkout_deltas(held, old, new);
    let flags_changed =
        old.is_some_and(|old| old.activity != new.activity || old.provisioned != new.provisioned);
    if (old.is_some() || index.is_some())
        && change == TaskChange::None
        && !git_changed
        && !pr_changed
        && !flags_changed
    {
        return PartialFields::default();
    }

    let contexts = &mut shown.to_mut().contexts;
    let Some(context) = index.and_then(|index| contexts.get_mut(index)) else {
        contexts.push(new.clone());
        return PartialFields::from_roster(new.current.as_ref());
    };
    overlay_checkout(context, old, new, git_changed, pr_changed);
    if let Some(old) = old {
        overlay!(context, old, new; activity, provisioned);
    }
    overlay_task(&mut context.current, start, feed, change)
}

#[derive(PartialEq, Eq)]
enum TaskChange {
    None,
    NewerFeed,
    RosterDelta,
}

impl TaskChange {
    fn between(fetched: Option<&Task>, start: Option<&Task>, feed: Option<&Task>) -> Self {
        match (task_order(fetched, feed), fetched, feed) {
            // An older feed cannot replace a newer reply, even across task IDs.
            (Some(Ordering::Greater), _, _) => Self::None,
            (Some(Ordering::Less), Some(fetched), Some(feed)) if fetched.id == feed.id => {
                Self::NewerFeed
            }
            (Some(Ordering::Less), _, _) => Self::RosterDelta,
            // Catch-up can report a task that was absent when the read began.
            _ if task_revision(fetched) == task_revision(feed) => Self::None,
            _ if task_revision(start) != task_revision(feed) => Self::RosterDelta,
            _ => Self::None,
        }
    }
}

fn overlay_task(
    current: &mut Option<Task>,
    start: Option<&Task>,
    feed: Option<&Task>,
    change: TaskChange,
) -> PartialFields {
    match (change, current, start, feed) {
        (TaskChange::None, ..) => PartialFields::default(),
        (TaskChange::NewerFeed, Some(shown), _, Some(new)) => {
            shown.status = new.status;
            shown.updated_at = new.updated_at;
            overlay_text(shown, None, new)
        }
        (_, Some(shown), Some(old), Some(new)) if shown.id == new.id => {
            overlay!(shown, old, new; status, updated_at);
            overlay_text(shown, Some(old), new)
        }
        (_, shown, _, new) => {
            *shown = new.cloned();
            PartialFields::from_roster(new)
        }
    }
}

fn task_order(fetched: Option<&Task>, feed: Option<&Task>) -> Option<Ordering> {
    Some(fetched?.updated_at?.cmp(&feed?.updated_at?))
}

fn git_changed(old: &Option<Git>, new: &Option<Git>) -> bool {
    match (old, new) {
        (Some(old), Some(new)) => {
            let mut old = old.clone();
            old.checked_at = new.checked_at;
            &old != new
        }
        _ => old != new,
    }
}

fn checkout_deltas(
    held: Option<&CrewContext>,
    admission: Option<&CrewContext>,
    feed: &CrewContext,
) -> (bool, bool) {
    let order = held
        .and_then(|held| held.git.as_ref().zip(feed.git.as_ref()))
        .map(|(held, feed)| feed.checked_at.cmp(&held.checked_at));
    if order == Some(Ordering::Less) {
        return (false, false);
    }
    let moved = order == Some(Ordering::Greater)
        && held.is_some_and(|held| !same_checkout(held.git.as_ref(), feed.git.as_ref()));
    let git = moved || admission.is_some_and(|old| git_changed(&old.git, &feed.git));
    let pull_request = admission.is_some_and(|old| {
        old.pull_request != feed.pull_request || old.pull_request_known != feed.pull_request_known
    });
    (git, pull_request)
}

fn overlay_checkout(
    context: &mut CrewContext,
    old: Option<&CrewContext>,
    new: &CrewContext,
    git_changed: bool,
    pr_changed: bool,
) {
    if !git_changed && !pr_changed {
        return;
    }
    let Some(old) = old else {
        context.git.clone_from(&new.git);
        replace_pull_request(context, new);
        return;
    };
    let moved = !same_checkout(context.git.as_ref(), new.git.as_ref())
        || !same_checkout(old.git.as_ref(), new.git.as_ref());
    if git_changed || moved {
        context.git.clone_from(&new.git);
    }
    if pr_changed || moved {
        overlay_pull_request(context, old, new, moved);
    }
}

fn overlay_pull_request(
    context: &mut CrewContext,
    old: &CrewContext,
    new: &CrewContext,
    moved: bool,
) {
    if !moved
        && let (Some(shown), Some(pr_old), Some(pr_new)) = (
            context.pull_request.as_mut(),
            old.pull_request.as_ref(),
            new.pull_request.as_ref(),
        )
        && let Some(key) = pr_key(pr_new)
        && pr_key(shown).as_ref() == Some(&key)
        && pr_key(pr_old).as_ref() == Some(&key)
    {
        overlay!(shown, pr_old, pr_new; title, url, state, checks);
        overlay!(context, old, new; pull_request_known);
    } else {
        replace_pull_request(context, new);
    }
}

fn replace_pull_request(context: &mut CrewContext, new: &CrewContext) {
    context.pull_request.clone_from(&new.pull_request);
    context.pull_request_known = new.pull_request_known;
}

fn pr_key(pr: &PullRequest) -> Option<String> {
    PrRef::from_url(&pr.url).map(|reference| reference.key)
}
