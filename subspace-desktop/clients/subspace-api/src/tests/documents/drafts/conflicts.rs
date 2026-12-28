use std::fs;

use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::{
    DocumentDraft, DocumentDraftLocation, DocumentWriteError, DraftDirectory, FIRST, SECOND,
    Service, THIRD, deliver, document, finish, published, read_document,
    rebase::{new_draft, replacement},
    remote_read, remote_save, run, server_draft, state,
};

#[test]
fn replacing_a_draft_uses_only_the_token_the_person_saw() {
    let mut second = server_draft(SECOND, "Edited elsewhere");
    second["title"] = json!("Another title");
    let third = server_draft(THIRD, "Changed again");
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Already saved")),
            remote_read(4, second.clone()),
            remote_read(4, second),
            remote_save("On this device", Some(SECOND), (409, json!({}))),
            remote_read(4, third.clone()),
            remote_read(4, third),
            remote_save(
                "On this device",
                Some(THIRD),
                (200, state(4, server_draft(FIRST, "On this device"))),
            ),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = session.read().unwrap().unwrap();
            edit.content = "On this device".into();
            let local = session.retain(&edit).unwrap();
            let DocumentWriteError::OtherDraft { draft } = session.read().unwrap_err() else {
                panic!("expected the other draft");
            };
            assert_eq!(draft.title, "Another title");
            assert_eq!(draft.content, "Edited elsewhere");
            let local = session.keep_local(&local, &draft).unwrap();
            let DocumentWriteError::OtherDraft { draft } = session.read().unwrap_err() else {
                panic!("expected the changed draft");
            };
            assert_eq!(draft.content, "Changed again");
            session.keep_local(&local, &draft).unwrap();
            let saved = deliver(&session).unwrap();
            assert_eq!(saved.content, "On this device");
            assert_eq!(saved.location(), DocumentDraftLocation::Server);
        },
    );
}

#[test]
fn the_editor_can_adopt_the_other_draft_or_discard_only_the_local_copy() {
    let other = server_draft(SECOND, "Edited elsewhere");
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Already saved")),
            remote_read(4, other.clone()),
            remote_read(4, server_draft(THIRD, "Changed again")),
            remote_read(4, other),
            remote_read(4, server_draft(SECOND, "Edited elsewhere")),
            finish("discard", SECOND, (409, json!({}))),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = session.read().unwrap().unwrap();
            edit.content = "On this device".into();
            let local = session.retain(&edit).unwrap();
            let DocumentWriteError::OtherDraft { draft } = session.read().unwrap_err() else {
                panic!("expected the other draft");
            };
            let adopted = session.use_other(&local, &draft).unwrap();
            assert_eq!(adopted.content, "Edited elsewhere");
            session.discard(&adopted).unwrap();
            assert_eq!(session.retained_draft().unwrap(), None);

            let adopted = session.read().unwrap().unwrap();
            session.discard(&adopted).unwrap();
            assert_eq!(session.retained_draft().unwrap(), None);
        },
    );
}

#[test]
fn a_refused_publish_leaves_an_edit_to_rebase_or_discard() {
    run(
        Service::Subspace,
        vec![
            read_document(document(8, 5, "Newer text")),
            remote_read(5, Value::Null),
            read_document(document(8, 5, "Newer text")),
            remote_read(5, Value::Null),
            new_draft(
                5,
                "With the newer text",
                (200, state(5, replacement(5, "With the newer text"))),
            ),
        ],
        |client| {
            for rebase in [false, true] {
                let directory = DraftDirectory::new();
                let session = directory.open(&client, &published());
                let mut edit = session.retain(&DocumentDraft::new(&published())).unwrap();
                edit.content = "Not yet retained".into();
                let DocumentWriteError::Conflict { current } =
                    session.publish(&mut edit).unwrap_err()
                else {
                    panic!("expected the newer document");
                };
                assert_eq!(
                    session.retained_draft().unwrap().unwrap().content,
                    "Not yet retained"
                );
                if rebase {
                    let mut merged = edit.clone();
                    merged.content = "With the newer text".into();
                    let merged = session.rebase(&merged, &current).unwrap();
                    assert_eq!(merged.base_revision, 5);
                    // Another window still shows the text from before the rebase.
                    let mut stale = edit;
                    let discarded = session.discard(&stale).unwrap_err();
                    let published = session.publish(&mut stale).unwrap_err();
                    let rebased = session.rebase(&stale, &current).unwrap_err();
                    stale.content = "Typed in the other window".into();
                    let typed = session.retain(&stale).unwrap_err();
                    for error in [discarded, published, rebased, typed] {
                        assert!(matches!(error, DocumentWriteError::DraftChanged));
                    }
                    assert_eq!(session.retained_draft().unwrap(), Some(merged));
                    assert_eq!(
                        deliver(&session).unwrap().location(),
                        DocumentDraftLocation::Server
                    );
                } else {
                    session.discard(&edit).unwrap();
                    assert_eq!(session.retained_draft().unwrap(), None);
                }
            }
        },
    );
}

#[test]
fn a_publish_that_meets_another_draft_keeps_both_until_one_is_chosen() {
    let other = server_draft(SECOND, "Edited elsewhere");
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Saved here")),
            read_document(document(7, 4, "Published")),
            remote_read(4, other.clone()),
            remote_read(4, other),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = session.read().unwrap().unwrap();
            assert!(matches!(
                session.publish(&mut edit),
                Err(DocumentWriteError::OtherDraft { .. })
            ));
            let reopened = directory.open(&client, &published());
            assert!(matches!(
                reopened.read(),
                Err(DocumentWriteError::OtherDraft { .. })
            ));
            let retained = reopened.retained_draft().unwrap().unwrap();
            assert_eq!(retained.content, "Saved here");
        },
    );
}

#[test]
fn a_draft_that_could_not_be_replaced_survives_a_discard() {
    let mut other = server_draft(SECOND, "Edited elsewhere");
    other["baseRevision"] = json!(5);
    run(
        Service::Subspace,
        vec![
            remote_read(5, other.clone()),
            remote_read(5, other.clone()),
            read_document(document(8, 5, "Newer text")),
            remote_read(5, other),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = DocumentDraft::new(&published());
            edit.content = "On this device".into();
            let edit = session.retain(&edit).unwrap();
            let DocumentWriteError::OtherDraft { draft } = session.read().unwrap_err() else {
                panic!("expected the other draft");
            };
            let edit = session.keep_local(&edit, &draft).unwrap();
            assert!(matches!(
                session.read(),
                Err(DocumentWriteError::Conflict { .. })
            ));
            session.discard(&edit).unwrap();
            assert_eq!(session.retained_draft().unwrap(), None);
        },
    );
}

#[test]
fn a_choice_to_replace_a_draft_survives_an_outage() {
    let other = server_draft(SECOND, "Edited elsewhere");
    run(
        Service::Subspace,
        vec![
            remote_read(4, other.clone()),
            remote_read(4, other.clone()),
            remote_save("On this device", Some(SECOND), (503, json!({}))),
            remote_read(4, other),
            remote_save(
                "On this device",
                Some(SECOND),
                (200, state(4, server_draft(THIRD, "On this device"))),
            ),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = DocumentDraft::new(&published());
            edit.content = "On this device".into();
            let edit = session.retain(&edit).unwrap();
            let DocumentWriteError::OtherDraft { draft } = session.read().unwrap_err() else {
                panic!("expected the other draft");
            };
            session.keep_local(&edit, &draft).unwrap();
            assert_eq!(
                deliver(&session).unwrap().location(),
                DocumentDraftLocation::Pending
            );
            assert_eq!(
                deliver(&session).unwrap().location(),
                DocumentDraftLocation::Server
            );
        },
    );
}

#[test]
fn discard_clears_the_local_copy_before_it_asks_the_server() {
    let directory = DraftDirectory::new();
    let folder = directory.0.clone();
    let mock = Mock::new(move |request| {
        if request.path == "/api/v1/me" {
            return (200, Service::Subspace.me());
        }
        if request.method == "POST" {
            let drafts = fs::read_dir(&folder)
                .unwrap()
                .filter(|entry| {
                    let path = entry.as_ref().unwrap().path();
                    path.extension()
                        .is_some_and(|extension| extension == "json")
                })
                .count();
            assert_eq!(drafts, 0, "quitting now must not bring the draft back");
            return (200, state(4, Value::Null).to_string());
        }
        (
            200,
            state(4, server_draft(FIRST, "To be discarded")).to_string(),
        )
    });
    let session = directory.open(&Service::Subspace.client(&mock), &published());
    let draft = session.read().unwrap().unwrap();
    session.discard(&draft).unwrap();
}
