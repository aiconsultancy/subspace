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
/// Acquires candidate board locks in `BTreeMap` board order so multi-board
/// traversals observe an atomic cross-board snapshot on every platform without
/// risking lock-order inversion.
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
    let locked = lock_candidate_stores(stores, &query.boards)?;
    let rules = rules_lock.read().map_err(storage_error)?.clone();
    let shown = |item: &RelatedItem| {
        !crate::hidden::hides(&rules, &item.hit.target.scope, &item.hit.document)
    };
    let mut items = Vec::new();
    for (board, store) in &locked {
        if !rules.includes(board) {
            continue;
        }
        items.extend(board_related(store, &shown, reference, query)?);
        if items.len() >= query.limit {
            items.truncate(query.limit);
            break;
        }
    }
    Ok(items)
}

fn lock_candidate_stores<'a>(
    stores: &'a BTreeMap<String, Mutex<database::Store>>,
    boards: &[String],
) -> Result<Vec<(&'a str, MutexGuard<'a, database::Store>)>, String> {
    stores
        .iter()
        .filter(|(board, _)| boards.is_empty() || boards.contains(board))
        .map(|(board, store_lock)| {
            let guard = store_lock.lock().map_err(storage_error)?;
            Ok((board.as_str(), guard))
        })
        .collect()
}

fn board_related(
    store: &database::Store,
    shown: &dyn Fn(&RelatedItem) -> bool,
    reference: &ReferenceIdentity,
    query: &RelatedQuery,
) -> Result<Vec<RelatedItem>, String> {
    let policy = database::policy(&store.connection)?;
    let (active, _) = database::selected(&store.connection)?;
    let Some(scope_key) = active.filter(|_| policy.enabled) else {
        return Ok(Vec::new());
    };
    let scope: Scope = serde_json::from_str(&scope_key).map_err(storage_error)?;
    let mut statement = store.connection.prepare(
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
