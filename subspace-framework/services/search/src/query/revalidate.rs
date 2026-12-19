use std::collections::BTreeMap;

use crate::{Hit, Service, database, storage_error};

const SECONDS_PER_DAY: i64 = 86_400;
const MAX_RECHECK_PASSES: usize = 3;

#[derive(Clone, Copy)]
pub(super) struct BoardSnapshot {
    pub(super) generation: i64,
    pub(super) observed: u64,
    pub(super) earliest_expiry: i64,
    pub(super) latest_refreshed: i64,
}

struct PendingBoard<'a> {
    board: &'a str,
    state: BoardSnapshot,
    indices: Vec<usize>,
}

pub(super) fn revalidate(
    service: &Service,
    hits: &[Hit],
    snapshots: &BTreeMap<String, BoardSnapshot>,
) -> Result<Vec<Hit>, String> {
    revalidate_with_revisions(
        service,
        hits,
        snapshots,
        crate::revision::Revision::SUPPORTED,
    )
}

pub(super) fn revalidate_with_revisions(
    service: &Service,
    hits: &[Hit],
    snapshots: &BTreeMap<String, BoardSnapshot>,
    use_revisions: bool,
) -> Result<Vec<Hit>, String> {
    let mut by_board: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
    for (index, hit) in hits.iter().enumerate() {
        by_board
            .entry(hit.target.scope.board.as_str())
            .or_default()
            .push(index);
    }
    let mut keep = vec![false; hits.len()];
    let mut active = collect_board_batches(by_board, snapshots)?;
    if !use_revisions {
        keep_sql_validated_atomically(service, active, hits, &mut keep)?;
        return Ok(collect_kept(hits, &keep));
    }
    for _ in 0..MAX_RECHECK_PASSES {
        let (still_fast, changed) = partition_fast(service, active, crate::now());
        if changed.is_empty() {
            mark_kept(&still_fast, &mut keep);
            return Ok(collect_kept(hits, &keep));
        }
        let mut next = still_fast;
        for batch in changed {
            if let Some(refreshed) = revalidate_board_batch(service, &batch, hits)? {
                next.push(refreshed);
            }
        }
        active = next;
    }
    keep_sql_validated_atomically(service, active, hits, &mut keep)?;
    Ok(collect_kept(hits, &keep))
}

/// Acquires every remaining board's store lock and SQLite read snapshot
/// together in deterministic `BTreeMap` board order so neither same-service
/// nor independent-connection writes can commit a clear on an already-validated
/// board while a later board is still being checked.
fn keep_sql_validated_atomically(
    service: &Service,
    mut batches: Vec<PendingBoard<'_>>,
    hits: &[Hit],
    keep: &mut [bool],
) -> Result<(), String> {
    batches.sort_by_key(|batch| batch.board);
    let mut locked = Vec::with_capacity(batches.len());
    for batch in &batches {
        locked.push((batch, service.lock_store(batch.board)?));
    }
    let mut snapshots = Vec::with_capacity(locked.len());
    for (batch, store) in &locked {
        let observed = store.revision.observed();
        let tx = store
            .connection
            .unchecked_transaction()
            .map_err(storage_error)?;
        let generation = database::selected(&tx)?.1;
        snapshots.push((batch, observed, generation, tx));
    }
    for (batch, observed, generation, tx) in &snapshots {
        if let Some(refreshed) = validate_in_transaction(tx, batch, hits, *observed, *generation)? {
            mark_kept(&[refreshed], keep);
        }
    }
    Ok(())
}

fn collect_kept(hits: &[Hit], keep: &[bool]) -> Vec<Hit> {
    hits.iter()
        .enumerate()
        .filter(|&(index, _)| keep[index])
        .map(|(_, hit)| hit.clone())
        .collect()
}

fn collect_board_batches<'a>(
    by_board: BTreeMap<&'a str, Vec<usize>>,
    snapshots: &'a BTreeMap<String, BoardSnapshot>,
) -> Result<Vec<PendingBoard<'a>>, String> {
    by_board
        .into_iter()
        .map(|(board, indices)| {
            let state = *snapshots.get(board).ok_or("Search scope is unavailable")?;
            Ok(PendingBoard {
                board,
                state,
                indices,
            })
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
        .partition(|item| is_snapshot_unchanged(service, item.board, &item.state, current_time))
}

fn mark_kept(boards: &[PendingBoard<'_>], keep: &mut [bool]) {
    for item in boards {
        for &index in &item.indices {
            keep[index] = true;
        }
    }
}

fn is_snapshot_unchanged(
    service: &Service,
    board: &str,
    state: &BoardSnapshot,
    current_time: i64,
) -> bool {
    crate::revision::Revision::SUPPORTED
        && current_time >= state.latest_refreshed
        && current_time <= state.earliest_expiry
        && service
            .revision(board)
            .is_some_and(|revision| revision.current(state.observed))
}

fn revalidate_board_batch<'a>(
    service: &Service,
    batch: &PendingBoard<'a>,
    hits: &[Hit],
) -> Result<Option<PendingBoard<'a>>, String> {
    let store = service.lock_store(batch.board)?;
    revalidate_locked_batch(&store, batch, hits)
}

fn revalidate_locked_batch<'a>(
    store: &database::Store,
    batch: &PendingBoard<'a>,
    hits: &[Hit],
) -> Result<Option<PendingBoard<'a>>, String> {
    let observed = store.revision.observed();
    let snapshot = store
        .connection
        .unchecked_transaction()
        .map_err(storage_error)?;
    let generation = database::selected(&snapshot)?.1;
    validate_in_transaction(&snapshot, batch, hits, observed, generation)
}

fn validate_in_transaction<'a>(
    snapshot: &rusqlite::Transaction<'_>,
    batch: &PendingBoard<'a>,
    hits: &[Hit],
    observed: u64,
    generation: i64,
) -> Result<Option<PendingBoard<'a>>, String> {
    if generation != batch.state.generation {
        return Ok(None);
    }
    let policy = database::policy(snapshot)?;
    let Some(first_index) = batch.indices.first().copied() else {
        return Ok(None);
    };
    let scope = &hits[first_index].target.scope;
    let ids: Vec<&str> = batch
        .indices
        .iter()
        .map(|&index| hits[index].target.id.as_str())
        .collect();
    let current_docs = database::read_batch(snapshot, scope, &ids)?;
    let retention_secs = i64::from(policy.retention_days).saturating_mul(SECONDS_PER_DAY);
    let mut earliest_expiry = i64::MAX;
    let mut latest_refreshed = i64::MIN;
    let mut surviving = Vec::new();
    for &index in &batch.indices {
        let hit = &hits[index];
        if current_docs.get(&hit.target.id) == Some(&hit.document) {
            earliest_expiry =
                earliest_expiry.min(hit.document.refreshed_at.saturating_add(retention_secs));
            latest_refreshed = latest_refreshed.max(hit.document.refreshed_at);
            surviving.push(index);
        }
    }
    if surviving.is_empty() {
        return Ok(None);
    }
    Ok(Some(PendingBoard {
        board: batch.board,
        state: BoardSnapshot {
            generation: batch.state.generation,
            observed,
            earliest_expiry,
            latest_refreshed,
        },
        indices: surviving,
    }))
}
