use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use crate::{
    Document, Hit, Query, Scope, SearchResponse, Service, Target, database, limits,
    service::require_board, storage_error,
};

mod filters;
mod revalidate;

pub(crate) use filters::{push_facets, validate as validate_filters};
use revalidate::{BoardSnapshot, revalidate};

const CANDIDATES: usize = 101;
const RESPONSE_BYTES: usize = 1024 * 1024;
const SECONDS_PER_DAY: i64 = 86_400;
const REFRESHED_COLUMN: usize = 3;

pub(crate) fn search(
    service: &Service,
    query: &Query,
    reranker: Option<std::sync::Arc<dyn crate::Reranker>>,
) -> Result<SearchResponse, String> {
    search_filtered(service, query, &crate::Filters::default(), reranker)
}

pub(crate) fn search_filtered(
    service: &Service,
    query: &Query,
    filters: &crate::Filters,
    reranker: Option<std::sync::Arc<dyn crate::Reranker>>,
) -> Result<SearchResponse, String> {
    let expression = literal(query)?;
    filters::validate(filters)?;
    let (candidates, generations) = candidates(service, query, filters, &expression)?;
    let (ranked, ranking, warning) = crate::ranking::rank(reranker, query, &candidates);
    let sources = service.sources()?;
    let hits: Vec<Hit> = revalidate(service, &ranked, &generations)?
        .into_iter()
        .filter(|hit| service.shows(hit))
        .collect();
    let source_bytes = serde_json::to_vec(&sources).map_err(storage_error)?.len();
    let budget = RESPONSE_BYTES
        .saturating_sub(source_bytes)
        .saturating_sub(limits::RESPONSE_RESERVE);
    let (hits, truncated) = bound(hits, query.limit, budget);
    Ok(SearchResponse {
        hits,
        sources,
        ranking,
        warning,
        truncated,
    })
}

fn candidates(
    service: &Service,
    query: &Query,
    filters: &crate::Filters,
    expression: &str,
) -> Result<(Vec<Hit>, BTreeMap<String, BoardSnapshot>), String> {
    let rules = service.rules()?;
    for board in &query.boards {
        require_board(&service.inner.stores, board)?;
    }
    let mut hits = Vec::new();
    let mut snapshots = BTreeMap::new();
    let mut remaining = Duration::from_secs(2);
    for (board, store_lock) in service.inner.stores.iter().filter(|(board, _)| {
        rules.includes(board) && (query.boards.is_empty() || query.boards.contains(board))
    }) {
        let mut store = store_lock.lock().map_err(storage_error)?;
        let observed = store.revision.observed();
        let sql_started = Instant::now();
        let deadline = crate::deadline::Deadline::install(&mut store, sql_started + remaining)?;
        let snapshot = deadline
            .store()
            .connection
            .unchecked_transaction()
            .map_err(storage_error)?;
        let generation = database::selected(&snapshot)?.1;
        let hidden = rules.hidden.get(board.as_str());
        let (board_hits, earliest_expiry, latest_refreshed) =
            find(&snapshot, expression, filters, hidden)?;
        remaining = remaining.saturating_sub(sql_started.elapsed());
        snapshots.insert(
            board.clone(),
            BoardSnapshot {
                generation,
                observed,
                earliest_expiry,
                latest_refreshed,
            },
        );
        hits.extend(board_hits);
        hits.sort_by(|left, right| left.score.total_cmp(&right.score));
        hits.truncate(CANDIDATES);
    }
    Ok((hits, snapshots))
}

fn literal(query: &Query) -> Result<String, String> {
    if query.text.len() > limits::MAX_QUERY
        || query.limit == 0
        || query.limit > limits::MAX_RESULTS
        || query.boards.len() > limits::MAX_BOARDS
    {
        return Err("Search query exceeds supported bounds".into());
    }
    let text: String = query
        .text
        .chars()
        .filter(|character| !('\u{0300}'..='\u{036f}').contains(character))
        .collect();
    let mut terms: Vec<String> = text
        .split(|character: char| !character.is_alphanumeric())
        .filter(|term| !term.is_empty())
        .map(|term| format!("\"{term}\""))
        .collect();
    if terms.len() > limits::MAX_TERMS {
        return Err("Search query contains too many terms".into());
    }
    if let Some(last) = terms.last_mut() {
        last.push('*');
    }
    Ok(terms.join(" AND "))
}

/// A board's best candidates for `expression`, at most [`CANDIDATES`]. The
/// documents its rule `hidden` hides are left out as they are read, so they
/// never take a candidate's place.
fn find(
    connection: &rusqlite::Connection,
    expression: &str,
    filters: &crate::Filters,
    hidden: Option<&crate::service::Hidden>,
) -> Result<(Vec<Hit>, i64, i64), String> {
    if expression.is_empty() {
        return Ok((Vec::new(), i64::MAX, i64::MIN));
    }
    let policy = database::policy(connection)?;
    let (active, _) = database::selected(connection)?;
    let Some(active) = active.filter(|_| policy.enabled) else {
        return Ok((Vec::new(), i64::MAX, i64::MIN));
    };
    let scope: Scope = serde_json::from_str(&active).map_err(storage_error)?;
    let (mut sql, values) = filters::sql(expression, &active, &policy, filters);
    if hidden.is_none() {
        sql.push_str(&format!(" LIMIT {CANDIDATES}"));
    }
    let mut statement = connection.prepare(&sql).map_err(storage_error)?;
    let rows = statement
        .query_map(rusqlite::params_from_iter(values), |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, f64>(2)?,
                row.get::<_, i64>(REFRESHED_COLUMN)?,
            ))
        })
        .map_err(storage_error)?;
    let retention_secs = i64::from(policy.retention_days).saturating_mul(SECONDS_PER_DAY);
    let mut earliest_expiry = i64::MAX;
    let mut latest_refreshed = i64::MIN;
    let mut found = Vec::new();
    for row in rows {
        let (json, excerpt, score, refreshed) = row.map_err(storage_error)?;
        let hit = decode((json, excerpt, score), &scope)?;
        if hidden.is_some_and(|hidden| hidden(&scope, &hit.document)) {
            continue;
        }
        earliest_expiry = earliest_expiry.min(refreshed.saturating_add(retention_secs));
        latest_refreshed = latest_refreshed.max(refreshed);
        found.push(hit);
        if found.len() >= CANDIDATES {
            break;
        }
    }
    Ok((found, earliest_expiry, latest_refreshed))
}

fn decode(row: (String, String, f64), scope: &Scope) -> Result<Hit, String> {
    let document: Document = serde_json::from_str(&row.0).map_err(storage_error)?;
    Ok(Hit {
        target: Target {
            scope: scope.clone(),
            id: document.id.clone(),
        },
        document,
        excerpt: prefix(&row.1, limits::EXCERPT_BYTES),
        score: row.2,
    })
}

fn bound(hits: Vec<Hit>, limit: usize, budget: usize) -> (Vec<Hit>, bool) {
    let mut truncated = hits.len() > limit;
    let mut bytes = 0_usize;
    let mut bounded = Vec::new();
    for mut hit in hits.into_iter().take(limit) {
        truncated |= hit.document.body.len() > limits::BODY_BYTES || hit.document.payload.is_some();
        hit.document.body = prefix(&hit.document.body, limits::BODY_BYTES);
        hit.document.payload = None;
        bytes = bytes
            .saturating_add(serde_json::to_vec(&hit).map_or(RESPONSE_BYTES, |json| json.len()));
        if bytes > budget {
            truncated = true;
            break;
        }
        bounded.push(hit);
    }
    (bounded, truncated)
}

fn prefix(text: &str, bytes: usize) -> String {
    let mut end = bytes.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].into()
}

#[cfg(test)]
mod revalidate_tests;
#[cfg(test)]
mod tests;
