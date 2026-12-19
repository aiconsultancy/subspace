use std::collections::BTreeMap;

use crate::{Hit, Service, database, storage_error};

pub(super) struct BoardSnapshot {
    pub(super) generation: i64,
    pub(super) observed: u64,
    pub(super) earliest_expiry: i64,
}

struct RevalidateBatch<'a> {
    board: &'a str,
    generation: i64,
    indices: &'a [usize],
}

pub(super) fn revalidate(
    service: &Service,
    hits: &[Hit],
    snapshots: &BTreeMap<String, BoardSnapshot>,
) -> Result<Vec<Hit>, String> {
    let mut by_board: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (index, hit) in hits.iter().enumerate() {
        by_board
            .entry(hit.target.scope.board.as_str())
            .or_default()
            .push(index);
    }
    let mut keep = vec![false; hits.len()];
    let mut pending_fast = collect_board_batches(by_board, snapshots)?;
    while !pending_fast.is_empty() {
        let (still_fast, changed) = partition_fast(service, pending_fast, crate::now());
        if changed.is_empty() {
            mark_kept(&still_fast, &mut keep);
            break;
        }
        revalidate_changed(service, &changed, hits, &mut keep)?;
        pending_fast = still_fast;
    }
    Ok(hits
        .iter()
        .enumerate()
        .filter(|&(index, _)| keep[index])
        .map(|(_, hit)| hit.clone())
        .collect())
}

type PendingBoard<'a> = (&'a str, &'a BoardSnapshot, Vec<usize>);

fn collect_board_batches<'a>(
    by_board: BTreeMap<&'a str, Vec<usize>>,
    snapshots: &'a BTreeMap<String, BoardSnapshot>,
) -> Result<Vec<PendingBoard<'a>>, String> {
    by_board
        .into_iter()
        .map(|(board, indices)| {
            let state = snapshots.get(board).ok_or("Search scope is unavailable")?;
            Ok((board, state, indices))
        })
        .collect()
}

fn partition_fast<'a>(
    service: &Service,
    pending: Vec<PendingBoard<'a>>,
    current_time: i64,
) -> (Vec<PendingBoard<'a>>, Vec<PendingBoard<'a>>) {
    pending
        .into_iter()
        .partition(|(board, state, _)| is_snapshot_unchanged(service, board, state, current_time))
}

fn mark_kept(boards: &[PendingBoard<'_>], keep: &mut [bool]) {
    for (_, _, indices) in boards {
        for &index in indices {
            keep[index] = true;
        }
    }
}

fn revalidate_changed(
    service: &Service,
    changed: &[PendingBoard<'_>],
    hits: &[Hit],
    keep: &mut [bool],
) -> Result<(), String> {
    for (board, state, indices) in changed {
        let batch = RevalidateBatch {
            board,
            generation: state.generation,
            indices,
        };
        revalidate_board_batch(service, &batch, hits, keep)?;
    }
    Ok(())
}

fn is_snapshot_unchanged(
    service: &Service,
    board: &str,
    state: &BoardSnapshot,
    current_time: i64,
) -> bool {
    crate::revision::Revision::SUPPORTED
        && current_time <= state.earliest_expiry
        && service
            .revision(board)
            .is_some_and(|revision| revision.current(state.observed))
}

fn revalidate_board_batch(
    service: &Service,
    batch: &RevalidateBatch<'_>,
    hits: &[Hit],
    keep: &mut [bool],
) -> Result<(), String> {
    let store = service.lock_store(batch.board)?;
    let snapshot = store
        .connection
        .unchecked_transaction()
        .map_err(storage_error)?;
    if database::selected(&snapshot)?.1 != batch.generation {
        return Ok(());
    }
    let Some(first_index) = batch.indices.first().copied() else {
        return Ok(());
    };
    let scope = &hits[first_index].target.scope;
    let ids: Vec<&str> = batch
        .indices
        .iter()
        .map(|&index| hits[index].target.id.as_str())
        .collect();
    let current_docs = database::read_batch(&snapshot, scope, &ids)?;
    for &index in batch.indices {
        let hit = &hits[index];
        if current_docs.get(&hit.target.id) == Some(&hit.document) {
            keep[index] = true;
        }
    }
    Ok(())
}
