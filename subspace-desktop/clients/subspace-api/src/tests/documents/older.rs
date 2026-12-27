//! The same reads and writes on a Subspace API without the shared routes.

use serde_json::json;

use crate::Error;

use super::{
    DOCUMENT, Exchange, ISSUE, PROJECT, Service, TITLE, TYPE, issues,
    reads::{CURSOR, read_everything, references, type_page, with},
    row, run,
    writes::{type_changes, write_everything},
};

#[test]
fn an_older_api_reads_documents_from_its_own_routes() {
    let linked = format!("/projects/{PROJECT}/documents");
    let types = "/project-document-types";
    let recent = with("lastEditedAt", json!("2026-01-01T01:00:00+01:00"));
    let exchanges = vec![
        Exchange::get(
            &linked,
            &[("cursor", CURSOR), ("q", TITLE)],
            references(row()),
        ),
        Exchange::get(&linked, &[], references(row())),
        Exchange::get(
            format!("{linked}/candidates"),
            &[("q", TITLE)],
            references(with("alreadyReferenced", json!(true))),
        ),
        Exchange::get(
            format!("{linked}/recent"),
            &[],
            json!({"items":vec![recent; 11]}),
        ),
        Exchange::get(
            format!("{linked}/{DOCUMENT}"),
            &[],
            with("content", json!("## Review")),
        ),
        Exchange::get(
            types,
            &[("includeRetired", "true")],
            type_page(8, Some(CURSOR)),
        ),
        Exchange::get(
            types,
            &[("includeRetired", "true"), ("cursor", CURSOR)],
            type_page(9, None),
        ),
    ];
    run(Service::Older, exchanges, read_everything);
}

#[test]
fn an_older_api_writes_documents_on_its_own_routes() {
    let linked = format!("/projects/{PROJECT}/documents");
    let mut exchanges = vec![
        Exchange::write(
            "POST",
            &linked,
            json!({"title":TITLE, "content":"## Review", "documentTypeId":TYPE, "version":7}),
            (201, row()),
        ),
        Exchange::write(
            "POST",
            format!("{linked}/attach"),
            json!({"version":7, "documentIds":[DOCUMENT]}),
            (200, json!({"version":8})),
        ),
        Exchange::write(
            "POST",
            format!("{linked}/detach"),
            json!({"version":8, "documentIds":[DOCUMENT]}),
            (200, json!({"version":9})),
        ),
    ];
    exchanges.extend(type_changes("/project-document-types"));
    run(Service::Older, exchanges, write_everything);
}

#[test]
fn an_api_without_the_shared_issue_routes_lists_from_its_own() {
    let item = json!({"id":DOCUMENT, "reference":"NAV-DOC-4", "title":TITLE, "revision":4,
        "type":"spec", "archived":true});
    for service in [Service::ProjectsOnly, Service::Older] {
        let exchanges = vec![Exchange::get(
            format!("/issues/{ISSUE}/documents"),
            &[("cursor", CURSOR)],
            issues::page(item.clone()),
        )];
        run(service, exchanges, |client| {
            issues::list(&client, "spec", Some("NAV-DOC-4"));
            // Its documents have a key, which opens them.
            let read = client.read_document(&issues::target());
            assert!(matches!(read, Err(Error::Unsupported)));
        });
    }
}
