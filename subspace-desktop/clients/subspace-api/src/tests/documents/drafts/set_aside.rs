use serde_json::{Value, json};

use super::{
    DocumentDraft, DocumentDraftLocation, DocumentWriteError, DraftDirectory, FIRST, SECOND,
    Service, TITLE, finish, published, remote_read, remote_save, run, save, server_draft, state,
};
use crate::documents::DraftText;

fn earlier() -> DraftText {
    DraftText {
        title: TITLE.into(),
        content: "Earlier text".into(),
    }
}

#[test]
fn text_set_aside_stays_on_this_computer_until_the_draft_ends() {
    let continued = server_draft(SECOND, "Continued elsewhere");
    run(
        Service::Subspace,
        vec![
            remote_read(4, Value::Null),
            // The request has the draft's text alone.
            remote_save(
                "Saved here",
                None,
                (200, state(4, server_draft(FIRST, "Saved here"))),
            ),
            remote_read(4, continued.clone()),
            remote_read(4, continued),
            finish("discard", SECOND, (200, state(4, Value::Null))),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = DocumentDraft::new(&published());
            edit.content = "Saved here".into();
            edit.set_aside.push(earlier());
            let saved = save(&session, &edit).unwrap();
            assert_eq!(saved.location(), DocumentDraftLocation::Server);
            assert!(saved.set_aside == [earlier()]);

            let continued = session.read().unwrap().unwrap();
            assert_eq!(continued.content, "Continued elsewhere");
            assert!(continued.set_aside == [earlier()]);
            let reopened = directory.open(&client, &published());
            assert!(reopened.same_draft(&session));
            assert_eq!(reopened.retained_draft().unwrap(), Some(continued.clone()));

            session.discard(&continued).unwrap();
            assert_eq!(session.retained_draft().unwrap(), None);
        },
    );
}

#[test]
fn setting_text_aside_is_stored_although_the_draft_reads_the_same() {
    run(Service::Nett, Vec::new(), |client| {
        let directory = DraftDirectory::new();
        let session = directory.open(&client, &published());
        let new = DocumentDraft::new(&published());
        assert!(!new.is_stored());
        let mut edit = session.retain(&new).unwrap();
        assert!(edit.is_stored());
        edit.set_aside.push(earlier());
        let stored = session.retain(&edit).unwrap();
        assert_eq!(session.retained_draft().unwrap(), Some(stored.clone()));
        assert!(stored.set_aside == [earlier()]);
    });
}

#[test]
fn a_file_from_before_text_could_be_set_aside_still_reads() {
    let draft = json!({
        "title": TITLE, "content": "Kept", "base_revision": 4,
        "delivery": "Device", "generation": null
    });
    let draft: DocumentDraft = serde_json::from_value(draft).unwrap();
    assert!(draft.set_aside.is_empty());
}

#[test]
fn the_other_draft_can_replace_text_that_is_set_aside() {
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Already saved")),
            remote_read(4, server_draft(SECOND, "Edited elsewhere")),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = session.read().unwrap().unwrap();
            edit.content = "On this device".into();
            let mut edit = session.retain(&edit).unwrap();
            let DocumentWriteError::OtherDraft { draft } = session.read().unwrap_err() else {
                panic!("expected the other draft");
            };
            let own = edit.text();
            edit.set_aside.push(own.clone());
            let adopted = session.use_other(&edit, &draft).unwrap();
            assert_eq!(adopted.content, "Edited elsewhere");
            assert!(adopted.set_aside == [own]);
        },
    );
}
