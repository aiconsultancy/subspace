use serde_json::{Value, json};
use ureq::http::StatusCode;

use super::{
    DOCUMENT, Exchange, PROJECT, SHARED, input, run,
    writes::{add, create},
};
use crate::documents::{DocumentWriteError, TypeChange};

fn type_exchange(status: u16, reply: Value) -> Exchange {
    Exchange::write(
        "POST",
        "/document-types",
        json!({"name":"Runbook"}),
        (status, reply),
    )
}

#[test]
fn write_refusals_keep_problem_detail_and_both_validation_bodies() {
    let refusals = [
        (409, "This document type already exists.", false, false),
        (
            403,
            "You do not have permission to change these types.",
            false,
            false,
        ),
        (404, "Document type not found.", false, false),
        (400, "One or more validation errors occurred.", true, false),
        (400, "One or more errors occurred!", true, true),
    ];
    for service in SHARED {
        let exchanges = refusals.iter().map(|&(status, detail, validation, binding)| {
            let mut reply = if binding {
                json!({"statusCode":status, "message":detail})
            } else {
                json!({"type":"about:blank", "title":"Refused", "status":status, "detail":detail})
            };
            if validation {
                reply["errors"] = json!({"name":["Use a shorter name.", "Use one line."]});
            }
            type_exchange(status, reply)
        }).collect();
        run(service, exchanges, |client| {
            for (status, detail, validation, _) in refusals {
                let error = client
                    .change_document_type(TypeChange::Add("Runbook".into()))
                    .unwrap_err();
                assert_eq!(error.is_conflict(), status == 409);
                let displayed = error.to_string();
                let DocumentWriteError::Refused(problem) = error else {
                    panic!("expected a refusal for {status}: {error:?}");
                };
                assert_eq!(problem.status, StatusCode::from_u16(status).unwrap());
                assert_eq!(problem.detail.as_deref(), Some(detail));
                assert!(displayed.contains(detail));
                if validation {
                    assert_eq!(
                        problem.errors["name"],
                        ["Use a shorter name.", "Use one line."]
                    );
                    assert!(displayed.contains("Use a shorter name."));
                    assert!(displayed.contains("Use one line."));
                } else {
                    assert!(problem.errors.is_empty());
                }
            }
        });
    }
}

#[test]
fn a_conflict_says_whether_the_project_changed_and_never_retries() {
    const CHANGED: &str = "The project changed. Reload the documents and try again.";
    const ARCHIVED: &str = "The project is archived.";
    for service in SHARED {
        let project = |version| {
            Exchange::get(
                format!("/document-references/project/{PROJECT}"),
                &[("sort", "title")],
                json!({"version":version, "canChangeReferences":true, "items":[]}),
            )
        };
        let exchanges = vec![
            add(409, json!({"detail":"VERSION_CONFLICT"})),
            project(8),
            add(409, json!({"detail":ARCHIVED})),
            project(7),
            create(409, json!({"detail":"VERSION_CONFLICT"})),
            project(8),
        ];
        run(service, exchanges, |client| {
            let add = || client.change_project_document_reference(PROJECT, DOCUMENT, 7, true);
            let create = || client.create_project_document(PROJECT, &input());
            for (error, text) in [(add(), CHANGED), (add(), ARCHIVED), (create(), CHANGED)] {
                let error = error.unwrap_err();
                assert!(error.is_conflict());
                assert_eq!(error.to_string(), text);
            }
        });
    }
}

#[test]
fn lost_or_unreadable_write_responses_stay_unconfirmed() {
    for service in SHARED {
        let exchanges = vec![
            type_exchange(0, Value::Null),
            type_exchange(201, json!({})),
            type_exchange(503, json!({})),
        ];
        run(service, exchanges, |client| {
            for _ in 0..3 {
                let error = client
                    .change_document_type(TypeChange::Add("Runbook".into()))
                    .unwrap_err();
                assert!(matches!(error, DocumentWriteError::Unconfirmed));
            }
        });
    }
}
