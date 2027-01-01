//! What a hint touches in the shown state, and the reads it leads to.
use super::{Shared, Task, enqueue, following::beside};
use crate::{hub::IssueStatus, hub::State, live::IssueChanged};
use std::time::Instant;

/// Whether the hint touches the open issue and the shown list. Collaboration
/// writes (comments, threads, attachments, links, summaries, documents and
/// reviews) keep the issue's version, so a hint is never skipped by version:
/// replies older than what is held are dropped when they land instead.
pub(super) fn affects(state: &State, event: &IssueChanged) -> (bool, bool) {
    (open_issue(state, event), list(state, event))
}

fn same(id: &str, identifier: &str, event: &IssueChanged) -> bool {
    id == event.issue_id || identifier.eq_ignore_ascii_case(&event.identifier)
}

fn open_issue(state: &State, event: &IssueChanged) -> bool {
    let Some(issue) = state
        .snapshot
        .issue
        .as_ref()
        .filter(|issue| issue.profile_id == crate::PROFILE_ID)
    else {
        return false;
    };
    let (id, identifier) = issue
        .detail
        .as_ref()
        .map(|detail| (detail.fields.id.as_str(), detail.fields.identifier.as_str()))
        .unwrap_or((&issue.identifier, &issue.identifier));
    let parent = event
        .parent_identifier
        .as_deref()
        .is_some_and(|parent| parent.eq_ignore_ascii_case(identifier));
    let mut beside = issue.detail.iter().flat_map(beside);
    parent || same(id, identifier, event) || beside.any(|(id, name)| same(id, name, event))
}

fn list(state: &State, event: &IssueChanged) -> bool {
    if state.query.is_none() {
        return false;
    }
    let mut rows = state
        .snapshot
        .list
        .iter()
        .flat_map(|list| &list.groups)
        .flat_map(|group| &group.items);
    rows.any(|row| same(&row.fields.id, &row.fields.identifier, event))
        || state
            .snapshot
            .selected_project
            .as_deref()
            .is_none_or(|project| project.eq_ignore_ascii_case(&event.project_key))
}

/// A ready event or hint can arrive before the first detail has landed.
pub(super) fn update_issue(shared: &Shared, state: &mut State) {
    if state.snapshot.issue.as_ref().is_some_and(|issue| {
        issue.profile_id == crate::PROFILE_ID && issue.status == IssueStatus::Loading
    }) {
        state.live_reads.issue_after_load = Some(state.issue_key());
    } else {
        reread_issue(shared, state);
    }
}

/// Reads the open issue again when it is loaded, keeping what is shown.
/// While a read is out, one trailing read is owed instead.
pub(in crate::hub) fn reread_issue(shared: &Shared, state: &mut State) {
    let identifier = state
        .snapshot
        .issue
        .as_ref()
        .filter(|issue| {
            issue.profile_id == crate::PROFILE_ID && issue.status == IssueStatus::Loaded
        })
        .map(|issue| issue.identifier.clone());
    let key = state.issue_key();
    if let Some(identifier) = identifier
        && state.live_reads.issue.begin(key, Instant::now())
    {
        enqueue(shared, state, Task::Recheck(identifier));
    }
}

/// Reads the list head again, keeping the rows paged in below it.
/// While a read is out, one trailing read is owed instead.
pub(in crate::hub) fn reread_list(shared: &Shared, state: &mut State) {
    let key = state.list_key();
    if state.snapshot.list_loading {
        state.live_reads.list_after_load = Some(key);
        return;
    }
    if state.snapshot.list.is_none() {
        return;
    }
    if let Some(query) = state.query.clone()
        && state.live_reads.list.begin(key, Instant::now())
    {
        enqueue(shared, state, Task::ListHead(query));
    }
}

#[cfg(test)]
mod tests {
    use super::open_issue;
    use crate::hub::live::following::tests::showing;
    use serde_json::json;

    #[test]
    fn a_hint_for_any_issue_that_the_open_one_shows_touches_it() {
        let state = showing();
        let touches = |id: &str, identifier: &str, parent: Option<&str>| {
            let event = json!({"projectKey":"OPS","issueId":id,"identifier":identifier,
                "parentIdentifier":parent,"version":4});
            open_issue(&state, &serde_json::from_value(event).unwrap())
        };
        assert!(touches("1", "SUB-1", None));
        assert!(touches("9", "OPS-9", Some("SUB-1")), "a new sub-issue");
        // One that moved to another parent and project keeps its ID.
        assert!(touches("2", "OPS-4", Some("OPS-2")));
        assert!(touches("3", "NAV-3", None), "what blocks it");
        assert!(touches("4", "GONE-4", None), "its parent");
        assert!(!touches("9", "OPS-9", Some("OPS-2")));
    }
}
