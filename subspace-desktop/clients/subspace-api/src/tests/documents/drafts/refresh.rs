use serde_json::{Value, json};

use super::{
    DocumentDraft, DocumentDraftLocation, DocumentWriteError, DraftDirectory, FIRST, SECOND,
    Service, THIRD, document, finish, published, read_document, remote_error, remote_read,
    remote_save, run, save, server_draft, state,
};
use crate::Error;

#[test]
fn a_delivered_draft_follows_what_happens_to_it_elsewhere() {
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Saved here")),
            remote_read(4, server_draft(SECOND, "Continued elsewhere")),
            remote_read(5, Value::Null),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            assert_eq!(session.read().unwrap().unwrap().content, "Saved here");
            let continued = session.read().unwrap().unwrap();
            assert_eq!(continued.content, "Continued elsewhere");
            assert_eq!(continued.location(), DocumentDraftLocation::Server);
            // Published or discarded elsewhere.
            assert_eq!(session.read().unwrap(), None);
            assert_eq!(session.retained_draft().unwrap(), None);
        },
    );
}

#[test]
fn the_same_draft_read_again_may_still_be_on_its_way_to_be_published() {
    let saved = || remote_read(4, server_draft(FIRST, "Saved here"));
    run(
        Service::Subspace,
        vec![
            saved(),
            read_document(document(7, 4, "Published")),
            saved(),
            finish("publish", FIRST, (0, Value::Null)),
            saved(),
            remote_read(4, server_draft(SECOND, "Continued elsewhere")),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut draft = session.read().unwrap().unwrap();
            assert!(matches!(
                session.publish(&mut draft),
                Err(DocumentWriteError::Unconfirmed)
            ));
            let same = session.read().unwrap().unwrap();
            assert!(same.maybe_published());
            assert_eq!(same, draft);
            assert!(!session.read().unwrap().unwrap().maybe_published());
        },
    );
}

#[test]
fn offline_read_requires_a_retained_copy_and_discard_clears_that_copy() {
    run(
        Service::Subspace,
        vec![remote_error(503), remote_error(408), remote_error(429)],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            assert!(matches!(
                session.read(),
                Err(DocumentWriteError::Read(Error::UnexpectedStatus(503)))
            ));
            assert_eq!(client.features.failures(), 1, "the next stream reads it");
            let local = session.retain(&DocumentDraft::new(&published())).unwrap();
            assert_eq!(session.read().unwrap(), Some(local.clone()));
            assert!(matches!(
                session.discard(&local),
                Err(DocumentWriteError::Read(Error::UnexpectedStatus(429)))
            ));
            assert_eq!(session.retained_draft().unwrap(), None);
        },
    );
}

#[test]
fn signing_in_again_resumes_delivery_of_retained_text() {
    run(
        Service::Subspace,
        vec![
            remote_read(4, Value::Null),
            remote_save("Unsent text", None, (401, Value::Null)),
            remote_read(4, Value::Null),
            remote_save(
                "Unsent text",
                None,
                (200, state(4, server_draft(FIRST, "Unsent text"))),
            ),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = DocumentDraft::new(&published());
            edit.content = "Unsent text".into();
            assert!(matches!(
                save(&session, &edit),
                Err(DocumentWriteError::Read(Error::SignInNeeded))
            ));
            let reopened = directory.open(&client, &published());
            let saved = reopened.read().unwrap().unwrap();
            assert_eq!(saved.location(), DocumentDraftLocation::Server);
            assert_eq!(saved.content, "Unsent text");
        },
    );
}

#[test]
fn a_refresh_takes_the_new_token_when_the_text_is_unchanged() {
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Same text")),
            remote_read(4, server_draft(SECOND, "Same text")),
            remote_read(4, server_draft(SECOND, "Same text")),
            remote_save(
                "Further typing",
                Some(SECOND),
                (200, state(4, server_draft(THIRD, "Further typing"))),
            ),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = session.read().unwrap().unwrap();
            session.read().unwrap();
            edit.content = "Further typing".into();
            assert_eq!(
                save(&session, &edit).unwrap().location(),
                DocumentDraftLocation::Server
            );
        },
    );
}

#[test]
fn a_lost_connection_is_not_reported_as_a_changed_draft() {
    let mut unread = read_document(Value::Null);
    unread.reply = (503, json!({}));
    run(
        Service::Subspace,
        vec![remote_read(5, Value::Null), unread],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let pending = save(&session, &DocumentDraft::new(&published())).unwrap();
            assert_eq!(pending.location(), DocumentDraftLocation::Pending);
        },
    );
}
