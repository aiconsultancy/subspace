use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, RwLock};

use rusqlite::params;

use crate::{
    ReferenceIdentity, ReferenceMatch, RelatedItem, RelatedQuery, Scope, Target, database,
    hidden::Rules, revision::Revision, storage_error,
};

const MAX_RELATION_TYPE: usize = 128;
const MAX_RELATED: usize = 100;
const MAX_FILTERS: usize = 32;
const MAX_RELATED_RECHECKS: usize = 3;
const ID_COLUMN: usize = 0;
const DOCUMENT_COLUMN: usize = 1;
const RELATION_COLUMN: usize = 2;
const EXACT_COLUMN: usize = 3;
const EVIDENCE_COLUMN: usize = 4;
const CONFIDENCE_COLUMN: usize = 5;

struct BoardBatch<'a> {
    board: &'a str,
    observed: u64,
    items: Vec<RelatedItem>,
}

struct RelatedContext<'a> {
    stores: &'a BTreeMap<String, Mutex<database::Store>>,
    revisions: &'a BTreeMap<String, Arc<Revision>>,
    rules: &'a RwLock<Rules>,
    reference: &'a ReferenceIdentity,
    query: &'a RelatedQuery,
}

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
pub(crate) fn related(
    stores: &BTreeMap<String, Mutex<database::Store>>,
    revisions: &BTreeMap<String, Arc<Revision>>,
    rules_lock: &RwLock<Rules>,
    reference: &ReferenceIdentity,
    query: &RelatedQuery,
) -> Result<Vec<RelatedItem>, String> {
    validate_query(query)?;
    for board in &query.boards {
        crate::service::require_board(stores, board)?;
    }
    let ctx = RelatedContext {
        stores,
        revisions,
        rules: rules_lock,
        reference,
        query,
    };
    let mut batches: Vec<BoardBatch<'_>> = Vec::new();
    for (board, store_lock) in stores
        .iter()
        .filter(|(board, _)| query.boards.is_empty() || query.boards.contains(board))
    {
        if let Some(batch) = read_board_batch(&ctx, board, store_lock)? {
            batches.push(batch);
        }
    }
    let mut batches = revalidate_related_batches(&ctx, batches)?;
    batches.sort_by_key(|batch| batch.board);
    let final_rules = snapshot_rules(rules_lock)?;
    let mut items: Vec<RelatedItem> = batches
        .into_iter()
        .flat_map(|batch| batch.items)
        .filter(|item| {
            !crate::hidden::hides(&final_rules, &item.hit.target.scope, &item.hit.document)
        })
        .collect();
    items.truncate(query.limit);
    Ok(items)
}

fn read_board_batch<'a>(
    ctx: &RelatedContext<'a>,
    board: &'a str,
    store_lock: &Mutex<database::Store>,
) -> Result<Option<BoardBatch<'a>>, String> {
    if !snapshot_rules(ctx.rules)?.includes(board) {
        return Ok(None);
    }
    let store = store_lock.lock().map_err(storage_error)?;
    let observed = store.revision.observed();
    let rules = snapshot_rules(ctx.rules)?;
    if !rules.includes(board) {
        return Ok(None);
    }
    let shown = |item: &RelatedItem| {
        !crate::hidden::hides(&rules, &item.hit.target.scope, &item.hit.document)
    };
    let items = board_related(&store, &shown, ctx.reference, ctx.query)?;
    Ok((!items.is_empty()).then_some(BoardBatch {
        board,
        observed,
        items,
    }))
}

fn revalidate_related_batches<'a>(
    ctx: &RelatedContext<'a>,
    mut batches: Vec<BoardBatch<'a>>,
) -> Result<Vec<BoardBatch<'a>>, String> {
    if !Revision::SUPPORTED || batches.len() <= 1 {
        return Ok(batches);
    }
    for _ in 0..MAX_RELATED_RECHECKS {
        let (mut valid, stale): (Vec<_>, Vec<_>) = batches.into_iter().partition(|batch| {
            ctx.revisions
                .get(batch.board)
                .is_some_and(|revision| revision.current(batch.observed))
        });
        if stale.is_empty() {
            return Ok(valid);
        }
        for batch in stale {
            if let Some(store_lock) = ctx.stores.get(batch.board)
                && let Some(fresh) = read_board_batch(ctx, batch.board, store_lock)?
            {
                valid.push(fresh);
            }
        }
        batches = valid;
    }
    Ok(batches
        .into_iter()
        .filter(|batch| {
            ctx.revisions
                .get(batch.board)
                .is_some_and(|revision| revision.current(batch.observed))
        })
        .collect())
}

fn snapshot_rules(rules: &RwLock<Rules>) -> Result<Rules, String> {
    Ok(rules.read().map_err(storage_error)?.clone())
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
