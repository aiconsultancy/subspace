//! Relation reads keep their own failures and installation epoch.
use super::{Job, Shared, lock, merge_page, recheck::Held};
use crate::{
    Error, PageRequest,
    hub::{
        IssueSnapshot,
        state::issue::RelationPageFailure,
        worker::pages::{Extent, fill},
    },
    model::Page,
};

/// A relation page for the current page installation `epoch`. A
/// reply or error for a replaced page touches nothing.
pub(in crate::hub::worker) fn load(shared: &Shared, job: &Job, request: (&str, &PageRequest, u64)) {
    let (identifier, page_request, epoch) = request;
    let first = page_request.cursor.is_none();
    let held = if first {
        Held::of(&lock(&shared.state)).relations
    } else {
        0
    };
    let result = read_page(shared, identifier, page_request, held);

    let mut state = lock(&shared.state);
    if !job.current(&state) {
        return;
    }
    if let Some(issue) = state
        .snapshot
        .issue
        .as_mut()
        .filter(|issue| issue.epochs.relations == epoch)
    {
        install_page(issue, first, result);
    }
    state.changed();
}

fn read_page(
    shared: &Shared,
    identifier: &str,
    request: &PageRequest,
    held: usize,
) -> Result<Page<crate::model::Relation>, Error> {
    let mut page = shared.client.relations(identifier, request)?;
    fill_relation_page(shared, identifier, &mut page, held)?;
    Ok(page)
}

fn install_page(
    issue: &mut IssueSnapshot,
    first: bool,
    result: Result<Page<crate::model::Relation>, Error>,
) {
    issue.relations_loading = false;
    let Some(detail) = issue.detail.as_mut() else {
        return;
    };
    match result {
        Ok(page) if first => detail.relations = Some(page),
        Ok(page) => merge_page(&mut detail.relations, page, same_relation),
        Err(error) => {
            issue.relations_failure = Some(if first {
                RelationPageFailure::First
            } else {
                RelationPageFailure::Continuation
            });
            if first
                && matches!(
                    error,
                    Error::SignInNeeded | Error::Forbidden | Error::NotFound
                )
            {
                detail.relations = None;
            }
        }
    }
}

fn same_relation(a: &crate::model::Relation, b: &crate::model::Relation) -> bool {
    a.kind == b.kind && a.issue.fields.id == b.issue.fields.id
}

pub(super) fn fill_relation_page(
    shared: &Shared,
    identifier: &str,
    relations: &mut Page<crate::model::Relation>,
    rows: usize,
) -> Result<(), crate::Error> {
    let next = |cursor: &str| {
        let request = PageRequest {
            cursor: Some(cursor.into()),
            ..PageRequest::default()
        };
        shared.client.relations(identifier, &request)
    };
    let extent = Extent {
        rows,
        size: PageRequest::default().limit as usize,
    };
    fill(
        &mut relations.items,
        &mut relations.next_cursor,
        extent,
        next,
        same_relation,
    )
}
