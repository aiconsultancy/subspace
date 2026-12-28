//! A service that keeps drafts refuses those of a document that cannot be
//! edited now. That is not a service without them.

use serde_json::{Value, json};

use super::{
    DocumentDraft, DocumentDraftLocation, DocumentDraftSession, DocumentWriteError, DraftDirectory,
    Exchange, FIRST, SECOND, Service, document, finish, published, read_document, remote_error,
    remote_read, remote_save, run, server_draft, state,
};

fn archived() -> Exchange {
    let mut current = document(8, 4, "Published");
    current["archivedAt"] = json!("2026-12-20T10:00:00Z");
    read_document(current)
}

fn is_archived<T>(result: Result<T, DocumentWriteError>) -> bool {
    matches!(result, Err(DocumentWriteError::Archived { .. }))
}

/// A draft that the service has, or one with newer text on this computer.
fn drafted(session: &DocumentDraftSession, typed: bool) -> DocumentDraft {
    let mut draft = session.read().unwrap().unwrap();
    if typed {
        draft.content = "Further typing".into();
        draft = session.retain(&draft).unwrap();
    }
    draft
}

#[test]
fn an_archived_document_keeps_its_draft_on_both_sides() {
    let saved = || remote_read(4, server_draft(FIRST, "Saved here"));
    for (typed, place) in [
        (false, DocumentDraftLocation::Server),
        (true, DocumentDraftLocation::Pending),
    ] {
        let mut exchanges = vec![saved()];
        for _ in ["read", "discard"] {
            exchanges.extend([remote_error(404), archived()]);
        }
        // Unarchived since.
        exchanges.extend([read_document(document(9, 4, "Published")), saved()]);
        let token = if typed { SECOND } else { FIRST };
        if typed {
            let newer = state(4, server_draft(SECOND, "Further typing"));
            exchanges.push(remote_save("Further typing", Some(FIRST), (200, newer)));
        }
        exchanges.push(finish("publish", token, (200, state(5, Value::Null))));
        run(Service::Subspace, exchanges, |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut draft = drafted(&session, typed);
            assert!(is_archived(session.read()));
            assert!(is_archived(session.discard(&draft)));
            assert_eq!(session.retained_draft().unwrap(), Some(draft.clone()));
            assert_eq!(draft.location(), place);
            assert_eq!(session.publish(&mut draft).unwrap(), 5);
            assert_eq!(session.retained_draft().unwrap(), None);
        });
    }
}

#[test]
fn a_document_the_person_may_no_longer_edit_keeps_its_draft_and_says_why() {
    let current = || read_document(document(7, 4, "Published"));
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Saved here")),
            remote_error(404),
            current(),
            current(),
            remote_error(404),
            current(),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut draft = drafted(&session, false);
            let read = session.read().unwrap_err();
            let published = {
                draft.content = "Further typing".into();
                session.publish(&mut draft).unwrap_err()
            };
            for refusal in [read, published] {
                assert_eq!(refusal.to_string(), "Draft unavailable.");
            }
            assert_eq!(draft.location(), DocumentDraftLocation::Pending);
            assert!(!draft.maybe_published());
        },
    );
}
