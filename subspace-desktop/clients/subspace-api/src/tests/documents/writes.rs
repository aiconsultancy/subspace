use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, PROJECT, SHARED, TITLE, TYPE, input, row, run, type_row};
use crate::{Client, documents::TypeChange};

pub(super) fn add(status: u16, reply: Value) -> Exchange {
    Exchange::write(
        "POST",
        format!("/document-references/project/{PROJECT}/add"),
        json!({"version":7, "documentIds":[DOCUMENT]}),
        (status, reply),
    )
}

pub(super) fn create(status: u16, reply: Value) -> Exchange {
    Exchange::write(
        "POST",
        "/documents",
        json!({"title":TITLE, "content":"## Review", "documentTypeId":TYPE,
            "referenceContext":{"target":{"kind":"project", "id":PROJECT}, "version":7}}),
        (status, reply),
    )
}

/// Adding, renaming and retiring one type on the catalogue at `path`.
pub(super) fn type_changes(path: &str) -> [Exchange; 3] {
    let mut renamed = type_row(2, true);
    renamed["name"] = json!("Handbook");
    let mut retired = renamed.clone();
    retired["version"] = json!(3);
    retired["isActive"] = json!(false);
    let row = format!("{path}/{TYPE}");
    [
        Exchange::write(
            "POST",
            path,
            json!({"name":"Runbook"}),
            (201, type_row(1, true)),
        ),
        Exchange::write(
            "PUT",
            &row,
            json!({"version":1, "name":"Handbook"}),
            (200, renamed),
        ),
        Exchange::write(
            "PUT",
            &row,
            json!({"version":2, "isActive":false}),
            (200, retired),
        ),
    ]
}

/// Every write, in the order the exchanges of [`run`] answer them.
pub(super) fn write_everything(client: Client) {
    client.create_project_document(PROJECT, &input()).unwrap();
    client
        .change_project_document_reference(PROJECT, DOCUMENT, 7, true)
        .unwrap();
    client
        .change_project_document_reference(PROJECT, DOCUMENT, 8, false)
        .unwrap();
    let created = client
        .change_document_type(TypeChange::Add("Runbook".into()))
        .unwrap();
    assert_eq!((created.choice.id.as_str(), created.version), (TYPE, 1));
    let renamed = client
        .change_document_type(TypeChange::Rename(created, "Handbook".into()))
        .unwrap();
    assert_eq!(
        (renamed.choice.name.as_str(), renamed.version),
        ("Handbook", 2)
    );
    let retired = client
        .change_document_type(TypeChange::SetActive(renamed, false))
        .unwrap();
    assert_eq!((retired.choice.is_active, retired.version), (false, 3));
}

#[test]
fn both_services_write_documents_on_the_shared_routes() {
    for service in SHARED {
        let mut exchanges = vec![
            create(
                201,
                json!({"document":row(), "outcome":"created",
                    "mentionOutcome":{"notified":[], "notNotified":[]}}),
            ),
            add(200, json!({"version":8, "outcome":"updated"})),
            Exchange::write(
                "POST",
                format!("/document-references/project/{PROJECT}/remove"),
                json!({"version":8, "documentIds":[DOCUMENT]}),
                (200, json!({"version":9, "outcome":"updated"})),
            ),
        ];
        exchanges.extend(type_changes("/document-types"));
        run(service, exchanges, write_everything);
    }
}
