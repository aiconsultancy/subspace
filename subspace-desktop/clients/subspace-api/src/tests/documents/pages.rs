use serde_json::{Value, json};

use super::{
    DOCUMENT, Exchange, PROJECT, SHARED, Service, TITLE, TYPE, capability, core, reads::with, run,
};
use crate::{
    Error, PageRequest,
    documents::{DocumentHomeRef, DocumentPosition, DocumentWriteError},
};

const PARENT: &str = "00000000-0000-4000-8000-000000000010";
const HOME: DocumentHomeRef<'static> = DocumentHomeRef::Project(PROJECT);
const FEATURE: &str = "documentNesting";
const SAVED_AT: &str = "2026-03-01T10:00:00Z";

/// A row as the lists of pages and favourites send it.
pub(super) fn page() -> Value {
    with("lastSavedAt", json!(SAVED_AT))
}

fn page_query(parent: &'static str) -> Vec<(&'static str, &'static str)> {
    vec![
        ("limit", "50"),
        ("homeKind", "project"),
        ("homeId", PROJECT),
        ("parentId", parent),
        ("sort", "position"),
    ]
}

fn change(body: Value, reply: (u16, Value)) -> Exchange {
    Exchange::write("PUT", format!("/documents/{DOCUMENT}/parent"), body, reply)
}

fn create(reply: (u16, Value)) -> Exchange {
    Exchange::write(
        "POST",
        "/documents",
        json!({"home":{"kind":"project","projectId":PROJECT},"parentId":PARENT, "title":TITLE, "content":"Text", "documentTypeId":TYPE}),
        reply,
    )
}

fn saved(parent: Option<&str>) -> Value {
    let mut document = core::document(8, 1, "Text");
    document["parentId"] = json!(parent);
    document["path"] = json!([{"id":PARENT,"title":"Parent page"}]);
    json!({"document":document,"outcome":"updated"})
}

#[test]
fn pages_take_the_server_order_and_cursor() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let mut first = page();
        first["version"] = json!(7);
        first["parentId"] = json!(PARENT);
        first["childCount"] = json!(2);
        let mut second = first.clone();
        second["id"] = json!(PARENT);
        second["title"] = json!("Alphabetically first");
        let mut next = page_query(PARENT);
        next.push(("cursor", "continued"));
        exchanges.extend([
            Exchange::get("/documents", &page_query("none"), json!({"items":[]})),
            Exchange::get(
                "/documents",
                &page_query(PARENT),
                json!({"items":[first, second],"nextCursor":"continued"}),
            ),
            Exchange::get("/documents", &next, json!({"items":[]})),
        ]);
        run(service, exchanges, |client| {
            let mut page = PageRequest::default();
            assert!(
                client
                    .document_pages(HOME, None, &page)
                    .unwrap()
                    .items
                    .is_empty()
            );
            let found = client.document_pages(HOME, Some(PARENT), &page).unwrap();
            assert_eq!(found.items[0].id, DOCUMENT);
            assert_eq!(found.items[0].child_count, 2);
            assert_eq!(found.items[0].revision_number, 4);
            assert_eq!(
                found.items[0].last_saved_at,
                SAVED_AT.parse::<chrono::DateTime<chrono::Utc>>().unwrap()
            );
            assert_eq!(found.items[1].id, PARENT);
            page.cursor = found.next_cursor;
            assert!(
                client
                    .document_pages(HOME, Some(PARENT), &page)
                    .unwrap()
                    .items
                    .is_empty()
            );
        });
    }
}

#[test]
fn the_move_picker_counts_archived_descendants_in_the_whole_home() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let mut query = page_query("none");
        query.retain(|(key, _)| *key != "parentId");
        query.push(("includeArchived", "true"));
        let mut archived = page();
        archived["version"] = json!(7);
        archived["archivedAt"] = json!(SAVED_AT);
        archived["parentId"] = json!(PARENT);
        exchanges.push(Exchange::get(
            "/documents",
            &query,
            json!({"items":[], "nextCursor":"continued"}),
        ));
        query.push(("cursor", "continued"));
        exchanges.push(Exchange::get(
            "/documents",
            &query,
            json!({"items":[archived]}),
        ));
        run(service, exchanges, |client| {
            let pages = client.document_tree(HOME).unwrap();
            assert_eq!(pages.len(), 1);
            assert!(pages[0].archived_at.is_some());
            assert_eq!(pages[0].parent_id.as_deref(), Some(PARENT));
        });
    }
}

#[test]
fn creates_a_child_and_moves_it_before_and_after_a_sibling() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.extend([
            create((201, saved(Some(PARENT)))),
            change(
                json!({"parentId":null,"version":7,"position":{"before":PARENT}}),
                (200, saved(None)),
            ),
            change(
                json!({"parentId":null,"version":7,"position":{"after":PARENT}}),
                (200, saved(None)),
            ),
        ]);
        run(service, exchanges, |client| {
            let child = client
                .create_document_page(HOME, PARENT, TITLE, "Text", Some(TYPE))
                .unwrap();
            assert_eq!(child.parent_id.as_deref(), Some(PARENT));
            assert_eq!(child.path[0].title, "Parent page");
            for position in [
                DocumentPosition::Before(PARENT),
                DocumentPosition::After(PARENT),
            ] {
                let moved = client
                    .set_document_parent(DOCUMENT, 7, None, Some(position))
                    .unwrap();
                assert!(moved.parent_id.is_none());
            }
        });
    }
}

#[test]
fn parent_and_create_refusals_keep_the_server_errors() {
    let parent_errors = [
        "This parent would create a loop.",
        "Choose a parent in the same home.",
    ];
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let body = json!({"parentId":PARENT,"version":7});
        for detail in parent_errors {
            exchanges.push(change(
                body.clone(),
                (400, json!({"errors":{"parentId":[detail]}})),
            ));
        }
        exchanges.push(create((403, json!({"detail":"Read only"}))));
        exchanges.push(create((0, Value::Null)));
        run(service, exchanges, |client| {
            for detail in parent_errors {
                assert!(matches!(
                    client.set_document_parent(DOCUMENT, 7, Some(PARENT), None),
                    Err(DocumentWriteError::Refused(refusal)) if refusal.errors.get("parentId").is_some_and(|errors| errors == &[detail])
                ));
            }
            assert!(
                matches!(client.create_document_page(HOME, PARENT, TITLE, "Text", Some(TYPE)),
                Err(DocumentWriteError::Refused(refusal)) if refusal.status.as_u16() == 403)
            );
            assert!(matches!(
                client.create_document_page(HOME, PARENT, TITLE, "Text", Some(TYPE)),
                Err(DocumentWriteError::Unconfirmed)
            ));
        });
    }
}

#[test]
fn a_stale_page_move_reads_the_current_document_without_retrying() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        for problem in [
            json!({"detail":"The document changed.","currentVersion":8}),
            json!({"detail":"The document changed."}),
        ] {
            exchanges.extend([
                change(json!({"parentId":PARENT,"version":7}), (409, problem)),
                Exchange::get(
                    format!("/documents/{DOCUMENT}"),
                    &[],
                    core::document(8, 1, "Text"),
                ),
            ]);
        }
        run(service, exchanges, |client| {
            for _ in 0..2 {
                assert!(matches!(
                    client.set_document_parent(DOCUMENT, 7, Some(PARENT), None),
                    Err(DocumentWriteError::Conflict { current }) if current.version == 8
                ));
            }
        });
    }
}

#[test]
fn missing_nesting_never_calls_the_page_routes() {
    for service in [Service::Older, Service::ProjectsOnly, Service::Nett] {
        run(service, capability(service, &[]), |client| {
            assert!(!client.supports_document_nesting().unwrap());
            assert!(matches!(
                client.document_pages(HOME, None, &PageRequest::default()),
                Err(Error::Unsupported)
            ));
            assert!(matches!(
                client.create_document_page(HOME, PARENT, TITLE, "Text", None),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
            assert!(matches!(
                client.set_document_parent(DOCUMENT, 7, None, None),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
        });
    }
}
