pub(super) mod milestone;
mod recheck;
mod relation_pages;

pub(super) use recheck::recheck;
pub(super) use relation_pages::load as relations;

use super::{Job, Shared, lock};
use crate::{Error, IssueQuery, PageRequest, hub::IssueStatus};
use std::time::Instant;

pub(super) fn load(shared: &Shared, job: &Job, identifier: &str) {
    restore(shared, job, identifier);
    let sent = Instant::now();
    let result = shared.client.issue(identifier);
    // A NETT token refused before it expires is renewed, and the issue
    // read again, instead of reported.
    if let Err(error) = result
        && !crate::hub::renewal::stands(shared, job.generation, sent, error)
    {
        return;
    }
    if let Ok(detail) = &result {
        _ = super::connection::ensure_states(shared, job, &detail.fields.project_key);
    }
    publish(shared, job, identifier, result);
}

/// Publish a fenced detail promptly while the existing worker revalidates
/// it via the API. No timeline or write basis is loaded from the cache.
fn restore(shared: &Shared, job: &Job, identifier: &str) {
    let Some(retained) = shared.client.cached_issue(identifier) else {
        return;
    };
    let mut state = lock(&shared.state);
    if job.current(&state)
        && let Some(issue) = state.snapshot.issue.as_mut()
        && issue.detail.is_none()
        && retained.current().is_some()
    {
        issue.retained = Some(retained);
        state.changed();
    }
}

fn publish(
    shared: &Shared,
    job: &Job,
    identifier: &str,
    result: Result<crate::model::IssueDetail, Error>,
) {
    let mut state = lock(&shared.state);
    if !job.current(&state) {
        return;
    }
    let mut needs_relations = false;
    if let Some(issue) = state.snapshot.issue.as_mut() {
        issue.retained = None;
        match result {
            Ok(mut detail) => {
                needs_relations =
                    crate::hub::issue::retain_legacy_relations(shared, issue, &mut detail);
                loaded(issue, detail);
            }

            Err(error) => {
                if !error.is_unreachable() {
                    issue.detail = None;
                    issue.milestone_name = None;
                    issue.milestone_loading = false;
                    issue.updated_at = None;
                    issue.timeline.reset();
                    issue.pull_requests = Default::default();
                    issue.todos = Default::default();
                    issue.decisions = Default::default();
                    issue.decision = Default::default();
                }
                issue.status = if error == Error::NotFound {
                    IssueStatus::Unavailable
                } else {
                    IssueStatus::Error(error.into())
                };
            }
        }
    }
    if needs_relations {
        crate::hub::issue::queue_first_relations(shared, &mut state);
    }
    follow_loaded(shared, &mut state, identifier);
    if state.live_reads.issue_after_load.take() == Some((job.generation, job.issue_revision)) {
        crate::hub::live::reread_issue(shared, &mut state);
    }
    state.changed();
}

fn follow_loaded(shared: &Shared, state: &mut crate::hub::state::State, identifier: &str) {
    if state
        .snapshot
        .issue
        .as_ref()
        .is_some_and(|issue| issue.status == IssueStatus::Loaded)
    {
        // Uploads kept for this issue when it closed show again now that
        // its ID is known, however it was opened.
        shared.follow_uploads(state);
        shared.enqueue(
            state,
            super::Task::PullRequests(
                identifier.into(),
                PageRequest {
                    limit: crate::hub::pull_requests::PAGE_SIZE,
                    cursor: None,
                },
                // A first page starts a new epoch; it is never fenced.
                0,
            ),
            crate::hub::ReadPriority::Visible,
        );
        milestone::queue(shared, state);
        crate::hub::todos::queue(shared, state);
        crate::hub::decisions::resume(shared, state);
        crate::hub::decision::resume_pending(shared, state);
    }
}

/// Reads again what an issue has beside its detail. `identifier` is the one in
/// its detail, by which its media lists are found, not one from before a move.
pub(super) fn queue_rest(shared: &Shared, state: &mut crate::hub::State, identifier: &str) {
    milestone::queue(shared, state);
    crate::hub::todos::queue(shared, state);
    state.refresh_media(identifier);
    crate::hub::decisions::refresh(shared, state);
    for task in [
        super::Task::Refresh(identifier.into()),
        // Links and unlinks keep the issue's version: read the head again.
        super::Task::PullRequests(
            identifier.into(),
            PageRequest {
                limit: crate::hub::pull_requests::PAGE_SIZE,
                cursor: None,
            },
            0,
        ),
    ] {
        shared.enqueue(state, task, crate::hub::ReadPriority::Visible);
    }
}

fn loaded(issue: &mut crate::hub::IssueSnapshot, detail: crate::model::IssueDetail) {
    if issue
        .detail
        .as_ref()
        .is_none_or(|before| before.fields.milestone_id != detail.fields.milestone_id)
    {
        issue.milestone_name = None;
    }
    issue.milestone_loading = detail.fields.milestone_id.is_some();
    issue.detail = Some(detail);
    replaced_pages(issue);
    issue.status = IssueStatus::Loaded;
    issue.updated_at = Some(Instant::now());
    issue.timeline.reset();
    issue.pull_requests.loading = true;
    issue.pull_requests.error = None;
}

/// The sub-issue and relation pages were replaced: continuations asked for
/// before are dropped when they land, so their loading and failure marks go.
pub(super) fn replaced_pages(issue: &mut crate::hub::IssueSnapshot) {
    issue.epochs.replaced();
    issue.children_loading = false;
    issue.children_failed = false;
    issue.relations_loading = false;
    issue.relations_failure = None;
}

/// Sub-issues past the first page, for the page installation `epoch`. A
/// reply or error for a replaced page touches nothing.
pub(super) fn children(shared: &Shared, job: &Job, query: &IssueQuery, epoch: u64) {
    let result = shared.client.issues(query);
    let mut state = lock(&shared.state);
    if !job.current(&state) {
        return;
    }
    if let Some(issue) = state
        .snapshot
        .issue
        .as_mut()
        .filter(|issue| issue.epochs.children == epoch)
    {
        issue.children_loading = false;
        match result {
            Ok(page) => {
                if let Some(detail) = issue.detail.as_mut() {
                    merge_page(&mut detail.children, page, |a, b| {
                        a.fields.id == b.fields.id
                    });
                }
            }
            Err(_) => {
                issue.children_failed = true;
            }
        }
    }
    state.changed();
}

pub(in crate::hub) fn merge_page<T>(
    target: &mut Option<crate::model::Page<T>>,
    incoming: crate::model::Page<T>,
    same: impl Fn(&T, &T) -> bool,
) {
    if let Some(target) = target {
        super::pages::extend_unique(&mut target.items, incoming.items, same);
        target.next_cursor = incoming.next_cursor;
    } else {
        *target = Some(incoming);
    }
}

#[cfg(test)]
mod tests;
