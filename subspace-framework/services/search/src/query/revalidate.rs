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
    let current_time = crate::now();
    for (board, indices) in by_board {
        let state = snapshots.get(board).ok_or("Search scope is unavailable")?;
        if is_snapshot_unchanged(service, board, state, current_time) {
            for index in indices {
                keep[index] = true;
            }
            continue;
        }
        let batch = RevalidateBatch {
            board,
            generation: state.generation,
            indices: &indices,
        };
        revalidate_board_batch(service, &batch, hits, &mut keep)?;
    }
    Ok(hits
        .iter()
        .enumerate()
        .filter(|&(index, _)| keep[index])
        .map(|(_, hit)| hit.clone())
        .collect())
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
