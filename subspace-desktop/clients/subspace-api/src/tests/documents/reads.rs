use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, ORG, PROJECT, SHARED, TITLE, row, run, type_row};
use crate::{Client, documents::DocumentTarget};

pub(super) const CURSOR: &str = "page+2/=";

/// One project's documents, with a second page, holding `item`.
pub(super) fn references(item: Value) -> Value {
    json!({"orgId":ORG, "target":{"kind":"project", "id":PROJECT},
        "version":7, "canChangeReferences":true, "items":[item], "nextCursor":CURSOR, "totalCount":2})
}

pub(super) fn with(key: &str, value: Value) -> Value {
    let mut row = row();
    row[key] = value;
    row
}

pub(super) fn type_page(version: u32, cursor: Option<&str>) -> Value {
    json!({"items":[type_row(version, true)], "canManage":true, "nextCursor":cursor})
}

/// Every read, in the order the exchanges of [`run`] answer them.
pub(super) fn read_everything(client: Client) {
    let page = client
        .search_project_documents(PROJECT, false, Some(CURSOR), "  Release & review  ")
        .unwrap();
    assert_eq!(page.version, 7);
    assert!(page.can_change_references);
    assert_eq!(page.next_cursor.as_deref(), Some(CURSOR));
    assert_eq!(page.items[0].id, DOCUMENT);
    let blank = client.search_project_documents(PROJECT, false, None, " \t ");
    assert_eq!(blank.unwrap(), page);
    let candidates = client
        .search_project_documents(PROJECT, true, None, TITLE)
        .unwrap();
    assert!(candidates.items[0].already_referenced);
    let recent = client.recent_project_documents(PROJECT).unwrap();
    assert_eq!(recent.len(), 10);
    assert_eq!(recent[0].last_edited_at.unwrap().timestamp(), 1_767_225_600);
    let content = client
        .read_document(&DocumentTarget::Project {
            project: PROJECT.into(),
            document: DOCUMENT.into(),
        })
        .unwrap();
    assert_eq!((content.title.as_str(), content.revision), (TITLE, 4));
    assert_eq!(content.content, "## Review");
    let list = client.all_document_types(true).unwrap();
    assert!(list.can_manage);
    assert!(list.next_cursor.is_none());
    let versions: Vec<_> = list.items.iter().map(|row| row.version).collect();
    assert_eq!(versions, [8, 9]);
}

#[test]
fn both_services_read_documents_from_the_shared_routes() {
    let linked = format!("/document-references/project/{PROJECT}");
    let recent = with("lastSavedAt", json!("2026-01-01T01:00:00+01:00"));
    for service in SHARED {
        let exchanges = vec![
            Exchange::get(
                &linked,
                &[("sort", "title"), ("cursor", CURSOR), ("query", TITLE)],
                references(row()),
            ),
            Exchange::get(&linked, &[("sort", "title")], references(row())),
            Exchange::get(
                format!("{linked}/candidates"),
                &[("sort", "title"), ("query", TITLE)],
                references(with("alreadyAttached", json!(true))),
            ),
            Exchange::get(
                &linked,
                &[("limit", "10")],
                json!({"items":vec![&recent; 11]}),
            ),
            Exchange::get(
                format!("/documents/{DOCUMENT}"),
                &[],
                with("content", json!("## Review")),
            ),
            Exchange::get(
                "/document-types",
                &[("includeRetired", "true")],
                type_page(8, Some(CURSOR)),
            ),
            Exchange::get(
                "/document-types",
                &[("includeRetired", "true"), ("cursor", CURSOR)],
                type_page(9, None),
            ),
        ];
        run(service, exchanges, read_everything);
    }
}
