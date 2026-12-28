use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, SHARED, Service, capability, run};
use crate::{
    Error, PageRequest,
    documents::{DocumentPosition, DocumentWriteError},
};

const FEATURE: &str = "documentFavourites";
const PATH: &str = "/me/document-favourites";
const ANCHOR: &str = "00000000-0000-4000-8000-000000000014";

fn set(body: Value, response: (u16, Value)) -> Exchange {
    Exchange::write("PUT", format!("{PATH}/{DOCUMENT}"), body, response)
}

#[test]
fn the_persons_order_and_cursor_are_preserved_including_archived_pages() {
    for service in SHARED {
        let mut last = super::pages::page();
        last["id"] = json!(ANCHOR);
        last["title"] = json!("Alphabetically first");
        last["version"] = json!(2);
        let mut first = super::pages::page();
        first["version"] = json!(3);
        first["archivedAt"] = json!("2026-03-01T10:00:00Z");
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.extend([
            Exchange::get(
                PATH,
                &[("limit", "50")],
                json!({"items":[first, last],"nextCursor":"more"}),
            ),
            Exchange::get(
                PATH,
                &[("limit", "50"), ("cursor", "more")],
                json!({"items":[]}),
            ),
        ]);
        run(service, exchanges, |client| {
            let mut page = PageRequest::default();
            let favourites = client.document_favourites(&page).unwrap();
            assert_eq!(favourites.items[0].id, DOCUMENT);
            assert!(favourites.items[0].archived_at.is_some());
            assert_eq!(favourites.items[1].id, ANCHOR);
            page.cursor = favourites.next_cursor;
            assert!(client.document_favourites(&page).unwrap().items.is_empty());
        });
    }
}

#[test]
fn adding_moving_and_removing_a_favourite_take_an_empty_success_reply() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.extend([
            set(json!({}), (204, Value::Null)),
            set(json!({"position":{"before":ANCHOR}}), (204, Value::Null)),
            set(json!({"position":{"after":ANCHOR}}), (204, Value::Null)),
            Exchange::write(
                "DELETE",
                format!("{PATH}/{DOCUMENT}"),
                Value::Null,
                (204, Value::Null),
            ),
        ]);
        run(service, exchanges, |client| {
            for position in [
                None,
                Some(DocumentPosition::Before(ANCHOR)),
                Some(DocumentPosition::After(ANCHOR)),
            ] {
                assert!(client.set_document_favourite(DOCUMENT, position).is_ok());
            }
            assert!(client.remove_document_favourite(DOCUMENT).is_ok());
        });
    }
}

#[test]
fn a_missing_anchor_and_a_lost_reply_are_reported() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.extend([
            set(
                json!({"position":{"after":ANCHOR}}),
                (400, json!({"errors":{"position":["Choose a favourite."]}})),
            ),
            set(json!({}), (0, Value::Null)),
        ]);
        run(service, exchanges, |client| {
            assert!(
                matches!(client.set_document_favourite(DOCUMENT, Some(DocumentPosition::After(ANCHOR))),
                Err(DocumentWriteError::Refused(refusal)) if refusal.errors.contains_key("position"))
            );
            assert!(matches!(
                client.set_document_favourite(DOCUMENT, None),
                Err(DocumentWriteError::Unconfirmed)
            ));
        });
    }
}

#[test]
fn missing_favourites_never_calls_the_persons_list_or_writes() {
    for service in [Service::Older, Service::ProjectsOnly, Service::Nett] {
        run(service, capability(service, &[]), |client| {
            assert!(!client.supports_document_favourites().unwrap());
            assert!(matches!(
                client.document_favourites(&PageRequest::default()),
                Err(Error::Unsupported)
            ));
            assert!(matches!(
                client.set_document_favourite(DOCUMENT, None),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
            assert!(matches!(
                client.remove_document_favourite(DOCUMENT),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
        });
    }
}
