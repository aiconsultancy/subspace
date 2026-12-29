use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, PROJECT, SHARED, Service, TITLE, TYPE, capability, core, run};
use crate::{
    Error, PageRequest,
    documents::{DocumentHomeRef, DocumentWriteError, TemplateHome, TemplateTarget},
};

const FEATURE: &str = "documentTemplates";
const TEMPLATE: &str = "00000000-0000-4000-8000-000000000013";
const HOME: DocumentHomeRef<'static> = DocumentHomeRef::Initiative(PROJECT);
const UPDATED: &str = "2026-03-01T10:00:00Z";

fn row() -> Value {
    json!({
        "id":TEMPLATE,"home":{"kind":"organisation"},"title":"Runbook",
        "documentTypeId":TYPE,"version":2,"archivedAt":null,"updatedAt":UPDATED,"canManage":true
    })
}

fn chosen() -> Value {
    json!({"title":TITLE, "home":{"kind":"initiative","initiativeId":PROJECT},"templateId":TEMPLATE,"documentTypeId":TYPE})
}

#[test]
fn template_pages_carry_update_dates_and_scope_to_the_home() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.push(Exchange::get(
            "/document-templates",
            &[
                ("limit", "50"),
                ("cursor", "more"),
                ("homeKind", "initiative"),
                ("homeId", PROJECT),
            ],
            json!({"items":[row()],"nextCursor":"rest","canManage":false}),
        ));
        run(service, exchanges, |client| {
            let page = PageRequest {
                cursor: Some("more".into()),
                ..PageRequest::default()
            };
            let templates = client.document_templates(HOME, &page).unwrap();
            assert_eq!(templates.next_cursor.as_deref(), Some("rest"));
            assert_eq!(templates.items[0].home, TemplateHome::Organisation);
            assert_eq!(
                templates.items[0].updated_at,
                UPDATED.parse::<chrono::DateTime<chrono::Utc>>().unwrap()
            );
        });
    }
}

#[test]
fn template_date_is_required() {
    for service in SHARED {
        let mut without_date = row();
        without_date.as_object_mut().unwrap().remove("updatedAt");
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.push(Exchange::get(
            "/document-templates",
            &[
                ("limit", "50"),
                ("homeKind", "initiative"),
                ("homeId", PROJECT),
            ],
            json!({"items":[without_date]}),
        ));
        run(service, exchanges, |client| {
            assert!(matches!(
                client.document_templates(HOME, &PageRequest::default()),
                Err(Error::InvalidResponse)
            ));
        });
    }
}

#[test]
fn creating_from_a_template_keeps_the_chosen_type_at_the_top_or_under_a_parent() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE, "documentNesting"]);
        let saved = json!({"document":core::document(1, 1, "Template text"),"outcome":"created"});
        let mut nested = chosen();
        nested["parentId"] = json!(DOCUMENT);
        exchanges.extend([
            Exchange::write("POST", "/documents", chosen(), (201, saved.clone())),
            Exchange::write("POST", "/documents", nested, (201, saved)),
        ]);
        run(service, exchanges, |client| {
            for target in [
                TemplateTarget::Initiative(PROJECT),
                TemplateTarget::Child {
                    home: HOME,
                    parent: DOCUMENT,
                },
            ] {
                assert_eq!(
                    client
                        .create_document_from_template(target, TITLE, TEMPLATE, Some(TYPE))
                        .unwrap()
                        .content,
                    "Template text"
                );
            }
        });
    }
}

#[test]
fn refusals_and_unconfirmed_copies_return_distinct_results() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.extend([
            Exchange::write(
                "POST",
                "/documents",
                chosen(),
                (
                    400,
                    json!({"errors":{"templateId":["Choose another template."]}}),
                ),
            ),
            Exchange::write("POST", "/documents", chosen(), (0, Value::Null)),
        ]);
        run(service, exchanges, |client| {
            assert!(
                matches!(client.create_document_from_template(TemplateTarget::Initiative(PROJECT), TITLE, TEMPLATE, Some(TYPE)),
                Err(DocumentWriteError::Refused(refusal)) if refusal.errors.contains_key("templateId"))
            );
            assert!(matches!(
                client.create_document_from_template(
                    TemplateTarget::Initiative(PROJECT),
                    TITLE,
                    TEMPLATE,
                    Some(TYPE)
                ),
                Err(DocumentWriteError::Unconfirmed)
            ));
        });
    }
}

#[test]
fn missing_template_capability_never_calls_template_routes() {
    for service in [Service::Older, Service::ProjectsOnly, Service::Nett] {
        run(service, capability(service, &[]), |client| {
            assert!(!client.supports_document_templates().unwrap());
            assert!(matches!(
                client.document_templates(HOME, &PageRequest::default()),
                Err(Error::Unsupported)
            ));
            assert!(matches!(
                client.create_document_from_template(
                    TemplateTarget::Initiative(PROJECT),
                    TITLE,
                    TEMPLATE,
                    Some(TYPE)
                ),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
        });
    }
}
