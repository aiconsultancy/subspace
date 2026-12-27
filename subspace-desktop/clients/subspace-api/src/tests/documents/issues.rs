//! The documents of an issue, on each kind of server.

use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, ISSUE, SHARED, Service, TITLE, reads::CURSOR, run};
use crate::{Client, Error, documents::DocumentTarget};

fn page(item: Value) -> Value {
    json!({"items":[item], "nextCursor":CURSOR})
}

fn list(client: &Client, kind: &str, reference: Option<&str>) {
    let page = client.issue_documents(ISSUE, Some(CURSOR)).unwrap();
    assert_eq!(page.next_cursor.as_deref(), Some(CURSOR));
    let [document] = &page.items[..] else {
        panic!("expected one document")
    };
    assert_eq!((document.id.as_str(), document.revision), (DOCUMENT, 4));
    assert_eq!(document.title, TITLE);
    assert_eq!(document.kind.as_deref(), Some(kind));
    assert_eq!(document.reference.as_deref(), reference);
    assert!(document.archived);
}

#[test]
fn both_services_read_issue_documents_from_the_shared_routes() {
    let route = format!("/issues/{ISSUE}/issue-documents");
    for service in SHARED {
        let mut item = json!({"id":DOCUMENT, "issueId":ISSUE, "title":TITLE, "version":5,
            "systemTypeKey":"system:specification", "systemTypeName":"Specification",
            "customSubtypeName":null, "revisionNumber":4, "archived":true});
        let reference = (service == Service::Subspace).then_some("NAV-DOC-4");
        if let Some(reference) = reference {
            item["reference"] = json!(reference);
            item["subtype"] = json!("Sign-in");
        }
        let mut document = item.clone();
        document["body"] = json!("## Review");
        let exchanges = vec![
            Exchange::get(&route, &[("cursor", CURSOR)], page(item)),
            Exchange::get(format!("{route}/{DOCUMENT}"), &[], document),
        ];
        run(service, exchanges, |client| {
            list(&client, "Specification", reference);
            let content = client.read_document(&target()).unwrap();
            assert_eq!((content.title.as_str(), content.revision), (TITLE, 4));
            assert_eq!(content.content, "## Review");
            assert_eq!(content.issue_id.as_deref(), Some(ISSUE));
        });
    }
}

#[test]
fn an_api_without_the_shared_issue_routes_lists_from_its_own() {
    let item = json!({"id":DOCUMENT, "reference":"NAV-DOC-4", "title":TITLE, "revision":4,
        "type":"spec", "archived":true});
    for service in [Service::ProjectsOnly, Service::Older] {
        let exchanges = vec![Exchange::get(
            format!("/issues/{ISSUE}/documents"),
            &[("cursor", CURSOR)],
            page(item.clone()),
        )];
        run(service, exchanges, |client| {
            list(&client, "spec", Some("NAV-DOC-4"));
            // Its documents have a key, which opens them.
            let read = client.read_document(&target());
            assert!(matches!(read, Err(Error::Unsupported)));
        });
    }
}

fn target() -> DocumentTarget {
    DocumentTarget::Issue {
        issue: ISSUE.into(),
        document: DOCUMENT.into(),
    }
}
