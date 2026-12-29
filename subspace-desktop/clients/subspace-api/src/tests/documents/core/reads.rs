use std::{
    sync::{Condvar, Mutex},
    time::Duration,
};

use serde_json::json;
use subspace_framework::client_test_support::Mock;

use super::super::ISSUE;
use super::{
    DOCUMENT, Exchange, PROJECT, REVISION, SAVED_AT, SHARED, Service, TITLE, document, edit,
    get_document, run,
};
use crate::{
    PageRequest,
    documents::{DocumentHomeKind, DocumentWriteError},
};

const PAGE_LIMIT: (&str, &str) = ("limit", "20");
const CURSOR: (&str, &str) = ("cursor", "next+/");

fn page() -> PageRequest {
    PageRequest {
        limit: 20,
        ..Default::default()
    }
}

#[test]
fn revision_history_keeps_server_order_and_reads_the_selected_revision() {
    let revision = json!({"id":REVISION, "number":4, "savedAt":SAVED_AT, "savedBy":null,
        "isCurrent":true, "restoredFromRevisionId":null, "restoredFromRevisionNumber":null});
    let mut older = revision.clone();
    older["number"] = json!(3);
    let mut full = revision.clone();
    full.as_object_mut().unwrap().extend(
        json!({"title":TITLE, "content":"Published", "documentId":DOCUMENT,
        "documentVersion":7, "currentRevisionNumber":4, "isArchived":false,
        "olderRevisionId":null, "newerRevisionId":null})
        .as_object()
        .unwrap()
        .clone(),
    );
    for service in SHARED {
        let path = format!("/documents/{DOCUMENT}/revisions");
        run(
            service,
            vec![
                Exchange::get(
                    &path,
                    &[PAGE_LIMIT],
                    json!({"items":[revision], "nextCursor":CURSOR.1}),
                ),
                Exchange::get(
                    &path,
                    &[PAGE_LIMIT, CURSOR],
                    json!({"items":[older], "nextCursor":null}),
                ),
                Exchange::get(format!("{path}/{REVISION}"), &[], full.clone()),
            ],
            |client| {
                let mut page = page();
                let latest = client.document_revisions(DOCUMENT, &page).unwrap();
                assert_eq!(latest.items[0].number, 4);
                page.cursor = latest.next_cursor;
                let older = client.document_revisions(DOCUMENT, &page).unwrap();
                assert_eq!(older.items[0].number, 3);
                let revision = client.read_document_revision(DOCUMENT, REVISION).unwrap();
                assert!(revision.summary.saved_by.is_none());
                assert_eq!(revision.content, "Published");
            },
        );
    }
}

#[test]
fn used_in_pages_projects_and_issues_with_the_server_cursor() {
    let issue = json!({"target":{"kind":"issue","id":ISSUE}, "label":"TEST-1: Release",
        "archived":false, "project":{"id":PROJECT, "name":"Test"}});
    let project = json!({"target":{"kind":"project","id":PROJECT}, "label":"Test",
        "archived":false, "project":null});
    for service in SHARED {
        let path = format!("/documents/{DOCUMENT}/references");
        run(
            service,
            vec![
                Exchange::get(
                    &path,
                    &[PAGE_LIMIT],
                    json!({"items":[issue], "nextCursor":CURSOR.1, "totalCount":2}),
                ),
                Exchange::get(
                    &path,
                    &[PAGE_LIMIT, CURSOR],
                    json!({"items":[project], "nextCursor":null, "totalCount":2}),
                ),
            ],
            |client| {
                let mut page = page();
                let uses = client.document_uses(DOCUMENT, &page).unwrap();
                assert_eq!(uses.items[0].target.kind, "issue");
                assert_eq!(uses.total_count, 2);
                page.cursor = uses.next_cursor;
                let uses = client.document_uses(DOCUMENT, &page).unwrap();
                assert_eq!(uses.items[0].target.kind, "project");
            },
        );
    }
}

#[test]
fn home_kinds_keep_both_organisation_spellings_and_unknown_names() {
    for (wire, expected) in [
        ("initiative", DocumentHomeKind::Initiative),
        ("organisation", DocumentHomeKind::Organisation),
        ("organization", DocumentHomeKind::Organisation),
        ("future", DocumentHomeKind::Other("future".into())),
    ] {
        let mut exchange = get_document(7);
        exchange.reply.1["home"]["kind"] = json!(wire);
        run(Service::Subspace, vec![exchange], |client| {
            let home = client.read_core_document(DOCUMENT).unwrap().home.unwrap();
            assert_eq!(home.kind, expected);
            assert_eq!(home.name, "Release");
        });
    }
}

#[test]
fn a_refused_save_never_takes_the_answer_of_a_read_already_on_its_way() {
    const LONG: Duration = Duration::from_secs(5);
    for service in SHARED {
        // How many reads of the document have reached the server.
        let reads = std::sync::Arc::new((Mutex::new(0), Condvar::new()));
        let counted = reads.clone();
        let mock = Mock::with_headers(move |request| {
            if request.path == service.identity_path() {
                return (200, vec![], service.me());
            }
            if request.method == "PUT" {
                return (409, vec![], json!({"detail":"Stale."}).to_string());
            }
            let (count, changed) = &*counted;
            let mut count = count.lock().unwrap();
            *count += 1;
            changed.notify_all();
            let version = if *count == 1 {
                // The first read answers with the old text, after the second.
                drop(changed.wait_timeout_while(count, LONG, |count| *count < 2));
                7
            } else {
                8
            };
            (200, vec![], document(version, version, "Text").to_string())
        });
        let client = service.client(&mock);
        std::thread::scope(|scope| {
            let early = scope.spawn(|| client.read_core_document(DOCUMENT).unwrap().version);
            let (count, changed) = &*reads;
            drop(changed.wait_timeout_while(count.lock().unwrap(), LONG, |count| *count < 1));
            let error = client.save_document(DOCUMENT, &edit()).unwrap_err();
            let DocumentWriteError::Conflict { current } = error else {
                panic!("{service:?}: expected the newer document, not {error}");
            };
            assert_eq!((current.version, early.join().unwrap()), (8, 7));
        });
    }
}

#[test]
fn the_reader_checks_the_home_even_for_an_owner_outside_the_channel() {
    for active in [true, false] {
        let mut exchange = get_document(7);
        exchange.reply.1["home"]["kind"] = json!("initiative");
        let initiative = Exchange::get(
            format!("/initiatives/{PROJECT}"),
            &[],
            json!({"ancestorArchived": !active, "access": {"canEditWork": active, "canManageSettings": active, "source":"organisation"}}),
        );
        run(Service::Subspace, vec![exchange, initiative], |client| {
            let home = client
                .read_document_with_access(DOCUMENT)
                .unwrap()
                .home
                .unwrap();
            let access = home.initiative_access.unwrap();
            assert_eq!(access.can_manage_documents(), active);
            assert_eq!(access.archived, !active);
        });
    }
}
