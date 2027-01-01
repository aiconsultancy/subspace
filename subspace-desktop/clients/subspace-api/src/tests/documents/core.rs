use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, ORG, PROJECT, SHARED, Service, TITLE, TYPE, run};
use crate::{
    Error, PageRequest,
    documents::{ArchiveChildren, DocumentEdit, DocumentWriteError},
};

mod reads;

const REVISION: &str = "00000000-0000-4000-8000-000000000006";
const SAVED_AT: &str = "2026-01-03T11:00:00+01:00";

pub(in crate::tests) fn document(version: u32, revision: u32, content: &str) -> Value {
    json!({
        "id": DOCUMENT, "orgId": ORG, "title": TITLE, "content": content,
        "version": version, "revisionNumber": revision, "lastSavedAt": SAVED_AT,
        "lastSavedBy": null, "archivedAt": null, "documentType": null,
        "home": {"kind":"project","id":PROJECT,"name":"Release"}
    })
}

fn edit() -> DocumentEdit<'static> {
    DocumentEdit {
        version: 7,
        base_revision: 4,
        title: TITLE,
        content: "Updated",
        document_type_id: None,
    }
}

fn save(service: Service, type_change: Option<Value>, reply: (u16, Value)) -> Exchange {
    let mut body = json!({"title":TITLE, "content":"Updated", "version":7});
    if service == Service::Nett {
        body["baseRevisionNumber"] = json!(4);
    }
    if let Some(change) = type_change {
        body["documentTypeId"] = change;
    }
    Exchange::write("PUT", format!("/documents/{DOCUMENT}"), body, reply)
}

fn restore(reply: (u16, Value)) -> Exchange {
    Exchange::write(
        "POST",
        format!("/documents/{DOCUMENT}/revisions/{REVISION}/restore"),
        json!({"version":7}),
        reply,
    )
}

fn get_document(version: u32) -> Exchange {
    Exchange::get(
        format!("/documents/{DOCUMENT}"),
        &[],
        document(version, 4, "Published"),
    )
}

#[test]
fn shared_save_keeps_sets_and_clears_the_type_and_restore_uses_the_revision_id() {
    for service in SHARED {
        let saved = json!({"document":document(8, 5, "Updated"), "outcome":"updated"});
        run(
            service,
            vec![
                save(service, None, (200, saved.clone())),
                save(service, Some(json!(TYPE)), (200, saved.clone())),
                save(service, Some(Value::Null), (200, saved.clone())),
                restore((200, saved)),
            ],
            |client| {
                let mut input = edit();
                assert_eq!(client.save_document(DOCUMENT, &input).unwrap().version, 8);
                input.document_type_id = Some(Some(TYPE));
                assert_eq!(
                    client.save_document(DOCUMENT, &input).unwrap().content,
                    "Updated"
                );
                input.document_type_id = Some(None);
                assert!(
                    client
                        .save_document(DOCUMENT, &input)
                        .unwrap()
                        .document_type
                        .is_none()
                );
                assert_eq!(
                    client
                        .restore_document_revision(DOCUMENT, REVISION, 7)
                        .unwrap()
                        .revision_number,
                    5
                );
            },
        );
    }
}

#[test]
fn stale_writes_return_current_text_and_other_refusals_keep_the_server_words() {
    for service in SHARED {
        let stale = json!({"detail":"Someone else saved this document."});
        let mut archived = get_document(8);
        archived.reply.1["archivedAt"] = json!(SAVED_AT);
        run(
            service,
            vec![
                save(service, None, (409, stale.clone())),
                get_document(8),
                restore((409, stale)),
                get_document(8),
                save(
                    service,
                    None,
                    (409, json!({"detail":"This document is archived."})),
                ),
                archived,
                restore((403, json!({"detail":"Restoring requires edit access."}))),
            ],
            |client| {
                let save = || client.save_document(DOCUMENT, &edit()).unwrap_err();
                let restore = || {
                    client
                        .restore_document_revision(DOCUMENT, REVISION, 7)
                        .unwrap_err()
                };
                for error in [save(), restore()] {
                    let DocumentWriteError::Conflict { current } = error else {
                        panic!("expected the newer document");
                    };
                    assert_eq!(
                        (current.version, current.content.as_str()),
                        (8, "Published")
                    );
                }
                assert_eq!(save().to_string(), "This document is archived.");
                assert_eq!(restore().to_string(), "Restoring requires edit access.");
            },
        );
    }
}

fn archive(service: Service, version: &'static str, action: &str, reply: (u16, Value)) -> Exchange {
    let mut action = Exchange::write(
        "POST",
        format!("/documents/{DOCUMENT}/{action}"),
        Value::Null,
        reply,
    );
    if service == Service::Subspace {
        action.query.insert("version", version);
    }
    action
}

#[test]
fn archive_and_unarchive_have_no_body_and_reject_a_known_stale_version() {
    for service in SHARED {
        let mut archived = document(8, 4, "Published");
        archived["archivedAt"] = json!(SAVED_AT);
        let restored = document(9, 4, "Published");
        let reason = "Unarchive the project before changing documents.";
        run(
            service,
            vec![
                get_document(7),
                archive(service, "7", "archive", (200, archived)),
                get_document(8),
                archive(service, "8", "unarchive", (200, restored)),
                get_document(9),
                get_document(9),
                get_document(9),
                archive(service, "9", "archive", (409, json!({"detail":reason}))),
                get_document(9),
            ],
            |client| {
                assert!(
                    client
                        .archive_document(DOCUMENT, 7, None)
                        .unwrap()
                        .archived_at
                        .is_some()
                );
                assert!(
                    client
                        .unarchive_document(DOCUMENT, 8)
                        .unwrap()
                        .archived_at
                        .is_none()
                );
                for error in [
                    client.archive_document(DOCUMENT, 8, None).unwrap_err(),
                    client.unarchive_document(DOCUMENT, 8).unwrap_err(),
                ] {
                    assert!(
                        matches!(error, DocumentWriteError::Conflict { current } if current.version == 9)
                    );
                }
                let error = client.archive_document(DOCUMENT, 9, None).unwrap_err();
                assert_eq!(error.to_string(), reason);
            },
        );
    }
}

#[test]
fn nesting_refusal_is_typed_and_both_choices_are_sent_as_query_parameters() {
    for service in SHARED {
        let mut exchanges = vec![
            get_document(7),
            archive(
                service,
                "7",
                "archive",
                (
                    409,
                    json!({"detail":"Choose what to do with the children.",
                "errors":{"children":["Choose what to do with the children."]}}),
                ),
            ),
        ];
        if service == Service::Nett {
            exchanges.push(Exchange::get(
                "/desktop/capabilities",
                &[],
                json!({"features":["documentNesting"]}),
            ));
        }
        for choice in ["moveUp", "archive"] {
            let mut action = archive(service, "7", "archive", (200, document(8, 4, "Published")));
            action.query.insert("children", choice);
            exchanges.extend([get_document(7), action]);
        }
        run(service, exchanges, |client| {
            assert!(matches!(
                client.archive_document(DOCUMENT, 7, None),
                Err(DocumentWriteError::ChildrenChoiceRequired(_))
            ));
            for choice in [ArchiveChildren::MoveUp, ArchiveChildren::Archive] {
                assert_eq!(
                    client
                        .archive_document(DOCUMENT, 7, Some(choice))
                        .unwrap()
                        .version,
                    8
                );
            }
        });
    }
}

#[test]
fn older_server_leaves_core_operations_unavailable_without_trying_a_route() {
    run(Service::Older, vec![], |client| {
        assert!(!client.supports_core_documents().unwrap());
        assert!(!client.supports_document_nesting().unwrap());
        assert!(matches!(
            client.read_core_document(DOCUMENT),
            Err(Error::Unsupported)
        ));
        assert!(matches!(
            client.document_revisions(DOCUMENT, &PageRequest::default()),
            Err(Error::Unsupported)
        ));
        assert!(matches!(
            client.read_document_revision(DOCUMENT, REVISION),
            Err(Error::Unsupported)
        ));
        assert!(matches!(
            client.document_uses(DOCUMENT, &PageRequest::default()),
            Err(Error::Unsupported)
        ));
        for result in [
            client.save_document(DOCUMENT, &edit()),
            client.restore_document_revision(DOCUMENT, REVISION, 7),
            client.archive_document(DOCUMENT, 7, None),
            client.unarchive_document(DOCUMENT, 7),
        ] {
            assert!(matches!(
                result,
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
        }
    });
}

#[test]
fn older_capability_lists_do_not_allow_archive_choices() {
    for service in [Service::ProjectsOnly, Service::Nett] {
        let mut exchanges = vec![get_document(7)];
        if service == Service::Nett {
            exchanges.push(Exchange::get(
                "/desktop/capabilities",
                &[],
                json!({"features":[]}),
            ));
        }
        run(service, exchanges, |client| {
            assert!(matches!(
                client.archive_document(DOCUMENT, 7, Some(ArchiveChildren::Archive)),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
        });
    }
}
