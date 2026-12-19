use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, RwLock};

use rusqlite::params;

use crate::{
    ReferenceIdentity, ReferenceMatch, RelatedItem, RelatedQuery, Scope, Target, database,
    hidden::Rules, storage_error,
};

const MAX_RELATION_TYPE: usize = 128;
const MAX_RELATED: usize = 100;
const MAX_FILTERS: usize = 32;
const MAX_RULE_RETRIES: usize = 4;
const ID_COLUMN: usize = 0;
const DOCUMENT_COLUMN: usize = 1;
const RELATION_COLUMN: usize = 2;
const EXACT_COLUMN: usize = 3;
const EVIDENCE_COLUMN: usize = 4;
const CONFIDENCE_COLUMN: usize = 5;

struct RelatedRow {
    id: String,
    document: String,
    relation_type: String,
    exact: bool,
    evidence: Option<String>,
    confidence: Option<f32>,
}

/// The documents related to `reference`, without those a board's current
/// visibility rules hide, which never count towards the limits.
///
/// Acquires enabled candidate board locks in `BTreeMap` board order so
/// multi-board traversals observe an atomic cross-board snapshot on every
/// platform without risking lock-order inversion, and retries if visibility
/// rules change during traversal.
pub(crate) fn related(
    stores: &BTreeMap<String, Mutex<database::Store>>,
    rules_lock: &RwLock<Rules>,
    reference: &ReferenceIdentity,
    query: &RelatedQuery,
) -> Result<Vec<RelatedItem>, String> {
    validate_query(query)?;
    for board in &query.boards {
        crate::service::require_board(stores, board)?;
    }
    for _ in 0..MAX_RULE_RETRIES {
        let rules_before = snapshot_rules(rules_lock)?;
        let locked = lock_candidate_stores(stores, &query.boards, Some(&rules_before))?;
        let rules_locked = snapshot_rules(rules_lock)?;
        if rules_locked.version != rules_before.version {
            continue;
        }
        let items = collect_locked(&locked, &rules_locked, reference, query)?;
        let rules_after = snapshot_rules(rules_lock)?;
        if rules_after.version == rules_locked.version {
            return Ok(items.into_iter().take(query.limit).collect());
        }
    }
    // Fallback under continuous rule churn: lock every requested store first
    // (preserving global store -> rules lock order), then hold the rules read
    // guard across collection so visibility and store snapshots stay atomic.
    let locked = lock_candidate_stores(stores, &query.boards, None)?;
    let rules = rules_lock.read().map_err(storage_error)?;
    let items = collect_locked(&locked, &rules, reference, query)?;
    Ok(items.into_iter().take(query.limit).collect())
}

fn snapshot_rules(rules_lock: &RwLock<Rules>) -> Result<Rules, String> {
    Ok(rules_lock.read().map_err(storage_error)?.clone())
}

fn collect_locked(
    locked: &[(&str, MutexGuard<'_, database::Store>)],
    rules: &Rules,
    reference: &ReferenceIdentity,
    query: &RelatedQuery,
) -> Result<Vec<RelatedItem>, String> {
    let shown = |item: &RelatedItem| {
        !crate::hidden::hides(rules, &item.hit.target.scope, &item.hit.document)
    };
    let mut snapshots = Vec::new();
    for (board, store) in locked {
        if !rules.includes(board) {
            continue;
        }
        let tx = store
            .connection
            .unchecked_transaction()
            .map_err(storage_error)?;
        let selected = database::selected(&tx)?;
        snapshots.push((tx, selected));
    }
    let mut items = Vec::new();
    for (tx, (active, _)) in &snapshots {
        items.extend(board_related(
            tx,
            active.as_deref(),
            &shown,
            reference,
            query,
        )?);
        if items.len() >= query.limit {
            break;
        }
    }
    Ok(items)
}

fn lock_candidate_stores<'a>(
    stores: &'a BTreeMap<String, Mutex<database::Store>>,
    boards: &[String],
    rules: Option<&Rules>,
) -> Result<Vec<(&'a str, MutexGuard<'a, database::Store>)>, String> {
    stores
        .iter()
        .filter(|(board, _)| {
            rules.is_none_or(|rules| rules.includes(board))
                && (boards.is_empty() || boards.contains(board))
        })
        .map(|(board, store_lock)| {
            let guard = store_lock.lock().map_err(storage_error)?;
            Ok((board.as_str(), guard))
        })
        .collect()
}

fn board_related(
    connection: &rusqlite::Connection,
    active: Option<&str>,
    shown: &dyn Fn(&RelatedItem) -> bool,
    reference: &ReferenceIdentity,
    query: &RelatedQuery,
) -> Result<Vec<RelatedItem>, String> {
    let policy = database::policy(connection)?;
    let Some(scope_key) = active.filter(|_| policy.enabled) else {
        return Ok(Vec::new());
    };
    let scope: Scope = serde_json::from_str(scope_key).map_err(storage_error)?;
    let mut statement = connection.prepare(
        "SELECT d.id,d.json,r.relation_type,r.exact,r.evidence,r.confidence FROM \"references\" r JOIN documents d ON d.scope=r.scope AND d.id=r.document_id WHERE r.scope=?1 AND r.identity=?2 AND d.refreshed>=?3 AND d.refreshed<=?4 ORDER BY d.refreshed DESC,d.id",
    ).map_err(storage_error)?;
    let rows = statement
        .query_map(
            params![
                scope_key,
                reference.as_str(),
                database::cutoff(&policy),
                crate::now()
            ],
            |row| {
                Ok(RelatedRow {
                    id: row.get(ID_COLUMN)?,
                    document: row.get(DOCUMENT_COLUMN)?,
                    relation_type: row.get(RELATION_COLUMN)?,
                    exact: row.get(EXACT_COLUMN)?,
                    evidence: row.get(EVIDENCE_COLUMN)?,
                    confidence: row.get(CONFIDENCE_COLUMN)?,
                })
            },
        )
        .map_err(storage_error)?;
    rows.filter_map(|row| match row {
        Ok(row)
            if query.relation_types.is_empty()
                || query.relation_types.contains(&row.relation_type) =>
        {
            Some(decode(&scope, row))
        }
        Ok(_) => None,
        Err(error) => Some(Err(storage_error(error))),
    })
    .filter(|item| item.as_ref().map_or(true, shown))
    .take(query.limit)
    .collect()
}

fn decode(scope: &Scope, row: RelatedRow) -> Result<RelatedItem, String> {
    let document = serde_json::from_str(&row.document).map_err(storage_error)?;
    let matched = if row.exact {
        ReferenceMatch::Exact
    } else {
        ReferenceMatch::Heuristic {
            evidence: row.evidence.unwrap_or_default(),
            confidence: row.confidence.unwrap_or_default(),
        }
    };
    Ok(RelatedItem {
        hit: crate::Hit {
            target: Target {
                scope: scope.clone(),
                id: row.id,
            },
            document,
            excerpt: String::new(),
            score: 0.0,
        },
        relation_type: row.relation_type,
        matched,
    })
}

fn validate_query(query: &RelatedQuery) -> Result<(), String> {
    if !(1..=MAX_RELATED).contains(&query.limit)
        || query.boards.len() > MAX_FILTERS
        || query.relation_types.len() > MAX_FILTERS
        || query
            .boards
            .iter()
            .chain(&query.relation_types)
            .any(|value| value.is_empty() || value.len() > MAX_RELATION_TYPE)
    {
        return Err("Related-items query exceeds its bounds".into());
    }
    Ok(())
}
