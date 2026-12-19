mod related;

use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::{
    IndexMetadata, ReferenceMatch, Scope, database, service::require_eligible, storage_error,
};

pub(crate) use related::related;

const MAX_REFERENCES: usize = 64;
/// The most documents one metadata write covers, as one upsert batch does.
const MAX_BATCH: usize = 100;
const MAX_VALUE: usize = 1024;
const MAX_RELATION_TYPE: usize = 128;

pub(crate) fn write(
    store: &mut database::Store,
    scope: &Scope,
    entries: &[(String, IndexMetadata)],
) -> Result<(), String> {
    if entries.len() > MAX_BATCH {
        return Err("Search index metadata exceeds its bounds".into());
    }
    for (id, metadata) in entries {
        validate(metadata, id)?;
    }
    let transaction = store
        .connection
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(storage_error)?;
    require_eligible(&transaction, scope)?;
    let _mutation = crate::revision::Mutation::begin(&store.revision);
    let scope_key = database::key(scope)?;
    for (id, metadata) in entries {
        write_one(&transaction, &scope_key, id, metadata)?;
    }
    transaction.commit().map_err(storage_error)
}

fn write_one(
    transaction: &rusqlite::Transaction<'_>,
    scope_key: &str,
    id: &str,
    metadata: &IndexMetadata,
) -> Result<(), String> {
    let exists = transaction
        .query_row(
            "SELECT 1 FROM documents WHERE scope=?1 AND id=?2",
            params![scope_key, id],
            |_| Ok(()),
        )
        .optional()
        .map_err(storage_error)?
        .is_some();
    if !exists {
        return Err("Search document is not retained in the active scope".into());
    }
    transaction
        .execute(
            "UPDATE documents SET project=?3 WHERE scope=?1 AND id=?2",
            params![scope_key, id, metadata.project],
        )
        .map_err(storage_error)?;
    transaction
        .execute(
            "DELETE FROM \"references\" WHERE scope=?1 AND document_id=?2",
            params![scope_key, id],
        )
        .map_err(storage_error)?;
    for reference in &metadata.references {
        let (exact, evidence, confidence) = match &reference.matched {
            ReferenceMatch::Exact => (true, None, None),
            ReferenceMatch::Heuristic {
                evidence,
                confidence,
            } => (false, Some(evidence.as_str()), Some(*confidence)),
        };
        transaction.execute(
            "INSERT INTO \"references\"(scope,document_id,identity,relation_type,exact,evidence,confidence) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![scope_key, id, reference.identity.as_str(), reference.relation_type, exact, evidence, confidence],
        ).map_err(storage_error)?;
    }
    Ok(())
}

fn validate(metadata: &IndexMetadata, id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > MAX_VALUE
        || metadata.project.as_ref().is_some_and(|value| value.is_empty() || value.len() > MAX_VALUE)
        || metadata.references.len() > MAX_REFERENCES
        || metadata.references.iter().any(|reference| {
            reference.relation_type.is_empty()
                || reference.relation_type.len() > MAX_RELATION_TYPE
                || matches!(&reference.matched, ReferenceMatch::Heuristic { evidence, confidence } if evidence.is_empty() || evidence.len() > MAX_VALUE || !(0.0..=1.0).contains(confidence))
        })
    {
        return Err("Search index metadata exceeds its bounds".into());
    }
    Ok(())
}
