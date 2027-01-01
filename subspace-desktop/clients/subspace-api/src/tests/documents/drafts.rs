use std::{fs, path::PathBuf};

use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, PROJECT, Service, TITLE, core::document, run};
use crate::{
    Client,
    documents::{
        CoreDocument, DocumentDraft, DocumentDraftLocation, DocumentDraftSession,
        DocumentWriteError,
    },
};

mod archived;
mod conflicts;
mod device;
mod discard;
mod identity;
mod rebase;
mod recovery;
mod refresh;
mod set_aside;

const FIRST: &str = "00000000-0000-4000-8000-000000000008";
const THIRD: &str = "00000000-0000-4000-8000-000000000010";
const SECOND: &str = "00000000-0000-4000-8000-000000000009";

struct DraftDirectory(PathBuf);

impl DraftDirectory {
    fn new() -> Self {
        Self(std::env::temp_dir().join(format!("document-drafts-{}", uuid::Uuid::new_v4())))
    }

    fn open(&self, client: &Client, published: &CoreDocument) -> DocumentDraftSession {
        client
            .open_document_draft_at(published, None, self.0.clone())
            .unwrap()
    }
}

impl Drop for DraftDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Type, then wait for the delivery.
fn save(
    session: &DocumentDraftSession,
    edit: &DocumentDraft,
) -> Result<DocumentDraft, DocumentWriteError> {
    session.retain(edit)?;
    deliver(session)
}

fn deliver(session: &DocumentDraftSession) -> Result<DocumentDraft, DocumentWriteError> {
    session.read().map(|draft| draft.expect("a retained draft"))
}

fn published() -> CoreDocument {
    serde_json::from_value(document(7, 4, "Published")).unwrap()
}

fn read_document(current: Value) -> Exchange {
    Exchange::get(format!("/documents/{DOCUMENT}"), &[], current)
}

fn remote_error(status: u16) -> Exchange {
    let mut read = remote_read(4, Value::Null);
    read.reply = (status, json!({"detail":"Draft unavailable."}));
    read
}

/// What a router says of a route it does not have.
fn missing_route() -> Exchange {
    let mut read = remote_read(4, Value::Null);
    read.reply = (404, json!({}));
    read
}

fn path() -> String {
    format!("/projects/{PROJECT}/document-drafts/project/{DOCUMENT}")
}

fn server_draft(token: &str, content: &str) -> Value {
    json!({"title":TITLE, "content":content, "baseRevision":4, "token":token})
}

fn state(latest: u32, draft: Value) -> Value {
    json!({"latestRevision":latest, "draft":draft})
}

fn remote_read(latest: u32, draft: Value) -> Exchange {
    Exchange::get(path(), &[], state(latest, draft))
}

fn remote_save(content: &str, expected: Option<&str>, reply: (u16, Value)) -> Exchange {
    let mut body = json!({"title":TITLE, "content":content, "baseRevision":4});
    if let Some(token) = expected {
        body["token"] = json!(token);
    }
    Exchange::write("PUT", path(), body, reply)
}

fn finish(action: &str, token: &str, reply: (u16, Value)) -> Exchange {
    Exchange::write(
        "POST",
        format!("{}/{action}", path()),
        json!({"token":token}),
        reply,
    )
}

#[test]
fn server_draft_reads_saves_publishes_and_discards_with_the_latest_token() {
    let first = server_draft(FIRST, "First edit");
    let second = server_draft(SECOND, "Second edit");
    run(
        Service::Subspace,
        vec![
            remote_read(4, Value::Null),
            remote_read(4, Value::Null),
            remote_save("First edit", None, (200, state(4, first.clone()))),
            remote_read(4, first.clone()),
            remote_read(4, first),
            remote_save("Second edit", Some(FIRST), (200, state(4, second.clone()))),
            read_document(document(7, 4, "Published")),
            remote_read(4, second),
            finish("publish", SECOND, (200, state(5, Value::Null))),
            remote_read(5, server_draft(FIRST, "Another device")),
            remote_read(5, server_draft(FIRST, "Another device")),
            finish("discard", FIRST, (200, state(5, Value::Null))),
            remote_read(5, Value::Null),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            assert_eq!(session.read().unwrap(), None);
            let mut edit = DocumentDraft::new(&published());
            edit.content = "First edit".into();
            assert_eq!(
                save(&session, &edit).unwrap().location(),
                DocumentDraftLocation::Server
            );
            let mut edit = session.read().unwrap().unwrap();
            assert_eq!(edit.base_revision, 4);
            edit.content = "Second edit".into();
            let draft = save(&session, &edit).unwrap();
            assert_eq!(session.publish(&mut draft.clone()).unwrap(), 5);
            let draft = session.read().unwrap().unwrap();
            assert_eq!(draft.content, "Another device");
            session.discard(&draft).unwrap();
            assert_eq!(session.read().unwrap(), None);
        },
    );
}

#[test]
fn remote_publish_keeps_the_draft_and_returns_the_newer_published_document() {
    let saved = server_draft(FIRST, "Unpublished");
    run(
        Service::Subspace,
        vec![
            remote_read(4, saved.clone()),
            read_document(document(7, 4, "Published")),
            remote_read(4, saved.clone()),
            finish(
                "publish",
                FIRST,
                (
                    409,
                    json!({"detail":"The draft no longer matches the current revision."}),
                ),
            ),
            read_document(document(8, 5, "Newer text")),
            remote_read(5, saved),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let draft = session.read().unwrap().unwrap();
            let error = session.publish(&mut draft.clone()).unwrap_err();
            assert!(
                matches!(error, DocumentWriteError::Conflict { current } if current.content == "Newer text")
            );
            assert_eq!(session.read().unwrap().unwrap().content, "Unpublished");
        },
    );
}

#[test]
fn a_refused_publication_leaves_no_doubt_about_the_text() {
    let saved = || remote_read(4, server_draft(FIRST, "Saved here"));
    let refusal = json!({"detail":"The project is locked."});
    let publication = [
        read_document(document(7, 4, "Published")),
        saved(),
        finish("publish", FIRST, (403, refusal)),
    ];
    let exchanges = std::iter::once(saved()).chain(publication).collect();
    run(Service::Subspace, exchanges, |client| {
        let directory = DraftDirectory::new();
        let session = directory.open(&client, &published());
        let mut draft = session.read().unwrap().unwrap();
        let error = session.publish(&mut draft).unwrap_err();
        assert_eq!(error.to_string(), "The project is locked.");
        assert!(!session.retained_draft().unwrap().unwrap().maybe_published());
    });
}

#[test]
fn a_draft_write_refusal_keeps_local_text_and_server_words() {
    run(
        Service::Subspace,
        vec![
            remote_read(4, Value::Null),
            remote_save(
                "Unpublished",
                None,
                (403, json!({"detail":"Draft editing is denied."})),
            ),
            remote_read(4, Value::Null),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = DocumentDraft::new(&published());
            edit.content = "Unpublished".into();
            assert_eq!(
                save(&session, &edit).unwrap_err().to_string(),
                "Draft editing is denied."
            );
            let draft = session.retained_draft().unwrap().unwrap();
            assert_eq!(draft.content, "Unpublished");
            session.discard(&draft).unwrap();
        },
    );
}

#[test]
fn a_document_opened_from_another_project_keeps_its_draft_in_its_home() {
    run(
        Service::Subspace,
        vec![remote_read(4, server_draft(FIRST, "Linked"))],
        |client| {
            let directory = DraftDirectory::new();
            let other = Some("00000000-0000-4000-8000-000000000011");
            let session = client
                .open_document_draft_at(&published(), other, directory.0.clone())
                .unwrap();
            assert_eq!(session.read().unwrap().unwrap().content, "Linked");
        },
    );
}

#[test]
fn the_opening_project_can_host_an_initiative_document() {
    let mut basis = published();
    let home = basis.home.as_mut().unwrap();
    home.kind = crate::documents::DocumentHomeKind::Initiative;
    home.id = "initiative-1".into();
    run(
        Service::Subspace,
        vec![remote_read(4, server_draft(FIRST, "Linked"))],
        |client| {
            let directory = DraftDirectory::new();
            let session = client
                .open_document_draft_at(&basis, Some(PROJECT), directory.0.clone())
                .unwrap();
            assert_eq!(session.read().unwrap().unwrap().content, "Linked");
        },
    );
}

#[test]
fn publish_uses_the_supplied_normalised_text_and_recovers_a_lost_reply() {
    let content = "First line\nSecond line\nThird line";
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Previously saved")),
            read_document(document(7, 4, "Published")),
            remote_read(4, server_draft(FIRST, "Previously saved")),
            remote_save(
                content,
                Some(FIRST),
                (200, state(4, server_draft(SECOND, content))),
            ),
            finish("publish", SECOND, (0, Value::Null)),
            read_document(document(8, 5, content)),
            remote_read(5, Value::Null),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = session.read().unwrap().unwrap();
            edit.content = "First line\r\nSecond line\rThird line".into();
            assert!(matches!(
                session.publish(&mut edit),
                Err(DocumentWriteError::Unconfirmed)
            ));
            assert_eq!(edit.location(), DocumentDraftLocation::Server);
            assert!(edit.maybe_published());
            assert_eq!(session.retained_draft().unwrap(), Some(edit.clone()));
            assert_eq!(edit.content, content);
            assert_eq!(session.publish(&mut edit).unwrap(), 5);
            assert_eq!(session.retained_draft().unwrap(), None);
        },
    );
}
