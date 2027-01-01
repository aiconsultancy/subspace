use super::{
    Job, Shared, Task, lock,
    pages::{Extent, extend_unique, fill},
};
use crate::{
    Error, ListQuery,
    hub::{HubStatus, ReadPriority},
    model::IssueGroup,
};
use std::time::Instant;

pub(super) fn load(shared: &Shared, job: &Job, query: &ListQuery) {
    let sent = Instant::now();
    let result = read_list(shared, job, query);
    // A NETT token refused before it expires is renewed, and the list read
    // again, instead of reported.
    if let Err(error) = result
        && !crate::hub::renewal::stands(shared, job.generation, sent, error)
    {
        return;
    }
    let mut state = lock(&shared.state);
    if !job.current(&state) {
        return;
    }
    match result {
        Ok(groups) => state.install_list(groups),
        Err(error) => {
            state.snapshot.list_loading = false;
            state.snapshot.status = HubStatus::Error(error.into());
        }
    }
    state.changed();
    drop(state);
    counts(shared, job, query);
    let mut state = lock(&shared.state);
    if job.current(&state)
        && state.live_reads.list_after_load.take() == Some((job.generation, job.revision))
    {
        crate::hub::live::reread_list(shared, &mut state);
    }
}

/// A live hint's read. The fresh first pages are followed with their own
/// cursors as far as each group was paged in, then replace the groups whole
/// as a new installation, so every shown row is read again and none is kept
/// from an older read. The shown rows stay on screen until then. The counts
/// are read again in the same spaced, coalesced read. A failed read leaves
/// the list as it is.
pub(super) fn head(shared: &Shared, job: &Job, query: &ListQuery) {
    let shown = Shown::of(&lock(&shared.state));
    let sent = Instant::now();
    if let Some(project) = query.selected_project() {
        // The rows do not wait for the choices of the workflow.
        _ = super::connection::ensure_states(shared, job, project);
    }
    let result = shared
        .client
        .issue_groups(query)
        .and_then(|fresh| repage(shared, query, fresh, &shown));
    let read = result.is_ok();
    // NETT: access went, so the rows shown go too, unless a token refused
    // before it expired was renewed and the list is read again. Subspace
    // API keeps showing them through a refused re-read, as before.
    let refused = match result {
        Err(error @ (Error::SignInNeeded | Error::Forbidden))
            if shared.client.service() == crate::Backend::Nett =>
        {
            crate::hub::renewal::stands(shared, job.generation, sent, error).then_some(error)
        }
        _ => None,
    };
    let mut state = lock(&shared.state);
    match (result, refused) {
        (Ok(fresh), _) => take_head(job, &mut state, query, fresh, &shown),
        (Err(_), Some(error)) if job.current(&state) => retire_list(&mut state, error),
        _ => {}
    }
    drop(state);
    if read {
        counts(shared, job, query);
    }
    land_head(shared, job, &mut lock(&shared.state));
}

/// Clears a list the person can no longer read. Its revision and
/// installation are retired too, so no count, page or read already out
/// can bring any of it back.
fn retire_list(state: &mut crate::hub::State, error: Error) {
    state.revision = state.revision.wrapping_add(1);
    state.snapshot.list = None;
    state.snapshot.list_id = state.snapshot.list_id.wrapping_add(1);
    state.snapshot.list_loading = false;
    state.snapshot.page_loading.clear();
    state.snapshot.page_errors.clear();
    state.snapshot.hidden_subissues_count = None;
    state.snapshot.my_issues_count = None;
    state.snapshot.status = HubStatus::Error(error.into());
    state.changed();
}

/// The installation a head read started from, and each group's shown rows.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Shown {
    list_id: u64,
    rows: Vec<(Option<String>, String, usize)>,
}

impl Shown {
    pub(super) fn of(state: &crate::hub::State) -> Self {
        let groups = state.snapshot.list.iter().flat_map(|list| &list.groups);
        Self {
            list_id: state.snapshot.list_id,
            rows: groups
                .map(|group| {
                    (
                        group.state_id.clone(),
                        group.state_type.clone(),
                        group.items.len(),
                    )
                })
                .collect(),
        }
    }

    /// The rows shown for the group with this identity; none for a new one.
    fn rows(&self, group: &IssueGroup) -> usize {
        self.rows
            .iter()
            .find(|(id, kind, _)| *id == group.state_id && *kind == group.state_type)
            .map_or(0, |(_, _, rows)| *rows)
    }
}

/// Pages each fresh group from its own cursor up to the rows shown before,
/// a bounded number of later pages; any failed page fails the read.
fn repage(
    shared: &Shared,
    query: &ListQuery,
    mut fresh: crate::model::IssueGroups,
    shown: &Shown,
) -> Result<crate::model::IssueGroups, Error> {
    for group in &mut fresh.groups {
        let extent = Extent {
            rows: shown.rows(group),
            size: crate::list::LATER_PAGE as usize,
        };
        let probe = IssueGroup {
            items: Vec::new(),
            ..group.clone()
        };
        // Terminal groups in the group summary are counts-only. If this group
        // was expanded, start with its standalone first page and fresh cursor.
        if extent.rows > 0
            && group.count > 0
            && group.items.is_empty()
            && group.next_cursor.is_none()
        {
            let page = shared.client.issue_group_page(query, &probe, None)?;
            group.items = page.items;
            group.next_cursor = page.next_cursor;
        }
        let next = |cursor: &str| shared.client.issue_group_page(query, &probe, Some(cursor));
        fill(
            &mut group.items,
            &mut group.next_cursor,
            extent,
            next,
            |a, b| a.fields.id == b.fields.id,
        )?;
    }
    Ok(fresh)
}

pub(super) fn take_head(
    job: &Job,
    state: &mut crate::hub::State,
    query: &ListQuery,
    fresh: crate::model::IssueGroups,
    shown: &Shown,
) {
    if !job.current(state) || state.query.as_ref() != Some(query) || state.snapshot.list_loading {
        return;
    }
    if state.snapshot.list.is_none() {
        return;
    }
    if Shown::of(state) != *shown {
        // Paged further while this read was out: it no longer covers what
        // is shown, so it is read again rather than installed.
        state.live_reads.list.owe();
        return;
    }
    state.snapshot.list = Some(fresh);
    // A new installation: continuations asked for before it are dropped
    // when they land, so their groups can be paged again at once.
    // Unlike `install_list`, the hub's status is left alone: a background
    // read must not clear an error another read reported.
    state.snapshot.list_id = state.snapshot.list_id.wrapping_add(1);
    state.snapshot.page_loading.clear();
    state.snapshot.page_errors.clear();
    state.snapshot.updated_at = Some(Instant::now());
    state.changed();
}

/// The read is back, whatever came of it: hints that arrived meanwhile owe
/// one trailing read.
fn land_head(shared: &Shared, job: &Job, state: &mut crate::hub::State) {
    if state.live_reads.list.land((job.generation, job.revision)) && job.current(state) {
        crate::hub::live::reread_list(shared, state);
    }
}

pub(in crate::hub) fn read_list(
    shared: &Shared,
    job: &Job,
    query: &ListQuery,
) -> Result<crate::model::IssueGroups, crate::Error> {
    if let Some(project) = query.selected_project() {
        super::connection::ensure_states(shared, job, project)?;
    }
    shared.client.issue_groups(query)
}

pub(super) fn counts(shared: &Shared, job: &Job, query: &ListQuery) {
    if !job.current(&lock(&shared.state)) {
        return;
    }
    let hidden = hidden_count(shared, query);
    let mut state = lock(&shared.state);
    if !job.current(&state) {
        return;
    }
    let shown = state
        .snapshot
        .list
        .as_ref()
        .map(|groups| groups.groups.iter().map(|group| group.count).sum::<u32>());
    state.snapshot.hidden_subissues_count = hidden
        .zip(shown)
        .map(|((all, roots), shown)| all.saturating_sub(roots.unwrap_or(shown)));
    state.changed();
    drop(state);
    my_count(shared, job);
}

/// Reads how many open issues the person has, in whichever project. Two reads
/// can be out at once, and only the one that began last counts.
pub(super) fn my_count(shared: &Shared, job: &Job) {
    let read = {
        let mut state = lock(&shared.state);
        state.live_reads.my_count += 1;
        state.live_reads.my_count
    };
    let mine = count_groups(shared, &ListQuery::my_count_parameters());
    let mut state = lock(&shared.state);
    if job.current(&state) && state.live_reads.my_count == read && mine.is_some() {
        state.snapshot.my_issues_count = mine;
        state.changed();
    }
}

fn hidden_count(shared: &Shared, query: &ListQuery) -> Option<(u32, Option<u32>)> {
    let all = count_groups(shared, &query.hidden_count_parameters().ok()??)?;
    let roots = match query.hidden_count_root_parameters().ok()? {
        Some(params) => Some(count_groups(shared, &params)?),
        None => None,
    };
    Some((all, roots))
}

fn count_groups(shared: &Shared, params: &[(String, String)]) -> Option<u32> {
    let groups = shared.client.count_groups(params).ok()?;
    Some(groups.groups.iter().map(|group| group.count).sum())
}

/// A group's next page, for the installation `list` it was asked for. A
/// reply or error for a replaced installation touches nothing: its loading,
/// error and cursor state belong to the new one.
pub(super) fn page(shared: &Shared, job: &Job, request: (&ListQuery, usize, &IssueGroup, u64)) {
    let (query, group, selected, list) = request;
    let result = shared
        .client
        .issue_group_page(query, selected, selected.next_cursor.as_deref());
    let mut state = lock(&shared.state);
    if !job.current(&state) || state.snapshot.list_id != list {
        return;
    }
    state.snapshot.page_loading.retain(|index| *index != group);
    if matches!(result, Err(Error::UnexpectedStatus(400))) && selected.next_cursor.is_some() {
        // A rejected cursor invalidates the list installation, including
        // first-page completion markers held by its readers.
        state.revision = state.revision.wrapping_add(1);
        state.snapshot.list_loading = true;
        state.snapshot.page_loading.clear();
        state.snapshot.page_errors.clear();
        state.changed();
        shared.enqueue(&mut state, Task::List(query.clone()), ReadPriority::Visible);
        return;
    }
    match result {
        Ok(page) => {
            if let Some(target) = state
                .snapshot
                .list
                .as_mut()
                .and_then(|list| list.groups.get_mut(group))
            {
                extend_unique(&mut target.items, page.items, |a, b| {
                    a.fields.id == b.fields.id
                });
                target.next_cursor = page.next_cursor;
            }
        }
        Err(_) => state.snapshot.page_errors.push(group),
    }
    state.changed();
}

#[cfg(test)]
mod tests;
