use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::{
    DocumentDraft, DocumentDraftLocation, DocumentWriteError, DraftDirectory, Exchange, FIRST,
    SECOND, Service, TITLE, deliver, document, finish, path, published, read_document, remote_read,
    run, save, server_draft, state,
};

fn latest(version: u32, revision: u32) -> Exchange {
    read_document(document(version, revision, "Newer text"))
}

pub(super) fn replacement(revision: u32, content: &str) -> Value {
    let mut saved = server_draft(SECOND, content);
    saved["baseRevision"] = json!(revision);
    saved
}

pub(super) fn new_draft(revision: u32, content: &str, reply: (u16, Value)) -> Exchange {
    Exchange::write(
        "PUT",
        path(),
        json!({"title":TITLE, "content":content, "baseRevision":revision}),
        reply,
    )
}

#[test]
fn a_rebase_keeps_the_text_when_a_revision_arrives_between_discard_and_save() {
    let old = server_draft(FIRST, "Edited text");
    run(
        Service::Subspace,
        vec![
            remote_read(4, old.clone()),
            latest(8, 5),
            remote_read(5, old),
            finish("discard", FIRST, (200, state(5, Value::Null))),
            new_draft(5, "Edited text", (409, json!({}))),
            remote_read(6, Value::Null),
            latest(9, 6),
            remote_read(6, Value::Null),
            new_draft(
                6,
                "Edited text",
                (200, state(6, replacement(6, "Edited text"))),
            ),
            latest(9, 6),
            remote_read(6, replacement(6, "Edited text")),
            finish("publish", SECOND, (200, state(7, Value::Null))),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let draft = session.read().unwrap().unwrap();
            let DocumentWriteError::Conflict { current } =
                session.publish(&mut draft.clone()).unwrap_err()
            else {
                panic!("expected a publication conflict");
            };
            let draft = session.rebase(&draft, &current).unwrap();
            let DocumentWriteError::Conflict { current } = session.read().unwrap_err() else {
                panic!("expected a new conflict");
            };
            assert_eq!(current.revision_number, 6);
            session.rebase(&draft, &current).unwrap();
            let rebased = deliver(&session).unwrap();
            assert_eq!(rebased.base_revision, 6);
            assert_eq!(rebased.content, "Edited text");
            assert_eq!(rebased.location(), DocumentDraftLocation::Server);
            assert_eq!(session.publish(&mut rebased.clone()).unwrap(), 7);
        },
    );
}

#[test]
fn a_rebase_from_a_failed_first_save_has_no_server_draft_to_discard() {
    run(
        Service::Subspace,
        vec![
            remote_read(5, Value::Null),
            latest(8, 5),
            remote_read(5, Value::Null),
            new_draft(
                5,
                "Edited text",
                (200, state(5, replacement(5, "Edited text"))),
            ),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut draft = DocumentDraft::new(&published());
            draft.content = "Edited text".into();
            let DocumentWriteError::Conflict { current } = save(&session, &draft).unwrap_err()
            else {
                panic!("expected a save conflict");
            };
            session
                .rebase(&session.retained_draft().unwrap().unwrap(), &current)
                .unwrap();
            let rebased = deliver(&session).unwrap();
            assert_eq!(rebased.base_revision, 5);
            assert_eq!(rebased.content, "Edited text");
            assert_eq!(rebased.location(), DocumentDraftLocation::Server);
        },
    );
}

#[test]
fn a_rebase_does_not_discard_another_devices_draft() {
    run(
        Service::Subspace,
        vec![
            remote_read(4, server_draft(FIRST, "Edited text")),
            remote_read(5, server_draft(SECOND, "Another edit")),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let draft = session.read().unwrap().unwrap();
            let current = serde_json::from_value(document(8, 5, "Newer text")).unwrap();
            session.rebase(&draft, &current).unwrap();
            assert!(matches!(
                session.read(),
                Err(DocumentWriteError::OtherDraft { .. })
            ));
            assert_eq!(
                session.retained_draft().unwrap().unwrap().content,
                "Edited text"
            );
        },
    );
}

pub(super) fn copy_draft(snapshot: &Path, recovered: &Path) {
    fs::create_dir(recovered).unwrap();
    for entry in fs::read_dir(snapshot).unwrap() {
        let entry = entry.unwrap();
        if entry.path().extension().is_some_and(|ext| ext == "json") {
            fs::copy(entry.path(), recovered.join(entry.file_name())).unwrap();
        }
    }
}

fn interrupted_rebase_server(
    snapshot: PathBuf,
    recovered: PathBuf,
    created: Arc<AtomicBool>,
) -> Mock {
    let discarded = AtomicBool::new(false);
    Mock::new(move |request| {
        if request.path == "/api/v1/me" {
            return (200, Service::Subspace.me());
        }
        let base = format!("/api/v1{}", path());
        match request.method.as_str() {
            "POST" => {
                assert_eq!(request.path, format!("{base}/discard"));
                assert_eq!(
                    serde_json::from_str::<Value>(&request.body).unwrap(),
                    json!({"token":FIRST})
                );
                assert!(!discarded.swap(true, Ordering::AcqRel));
                // Snapshot the persisted draft at the server's discard, before any create.
                copy_draft(&snapshot, &recovered);
                (0, String::new())
            }
            "PUT" => {
                assert_eq!(request.path, base);
                assert!(discarded.load(Ordering::Acquire));
                assert!(!created.swap(true, Ordering::AcqRel));
                assert_eq!(
                    serde_json::from_str::<Value>(&request.body).unwrap(),
                    json!({"baseRevision":5, "title":TITLE, "content":"Edited text"})
                );
                (200, state(5, replacement(5, "Edited text")).to_string())
            }
            method => {
                assert_eq!(method, "GET");
                assert_eq!(request.path, base);
                let remote = if created.load(Ordering::Acquire) {
                    replacement(5, "Edited text")
                } else if discarded.load(Ordering::Acquire) {
                    Value::Null
                } else {
                    server_draft(FIRST, "Edited text")
                };
                (200, state(5, remote).to_string())
            }
        }
    })
}

#[test]
fn a_rebase_reopens_after_discard_with_the_reply_lost() {
    let original = DraftDirectory::new();
    let restarted = DraftDirectory::new();
    let created = Arc::new(AtomicBool::new(false));
    let mock = interrupted_rebase_server(original.0.clone(), restarted.0.clone(), created.clone());
    let client = Service::Subspace.client(&mock);
    let current = serde_json::from_value(document(8, 5, "Newer text")).unwrap();
    let session = original.open(&client, &published());
    let draft = session.read().unwrap().unwrap();
    session.rebase(&draft, &current).unwrap();
    let pending = deliver(&session).unwrap();
    assert_eq!(pending.location(), DocumentDraftLocation::Pending);
    drop(session);
    drop(original);

    let session = restarted.open(&client, &current);
    assert_eq!(
        session.retained_draft().unwrap().unwrap().content,
        "Edited text"
    );
    let saved = session.read().unwrap().unwrap();
    assert!(created.load(Ordering::Acquire));
    assert_eq!(saved.location(), DocumentDraftLocation::Server);
    assert_eq!(saved.base_revision, 5);
    assert_eq!(saved.content, "Edited text");
}

type DiscardGate = Arc<(Mutex<bool>, Condvar)>;

fn stalled_discard_server(started: mpsc::Sender<()>, release: DiscardGate) -> Mock {
    let discarded = AtomicBool::new(false);
    let remote = Mutex::new(Value::Null);
    Mock::new(move |request| {
        if request.path == "/api/v1/me" {
            return (200, Service::Subspace.me());
        }
        let base = format!("/api/v1{}", path());
        match request.method.as_str() {
            "POST" => {
                assert_eq!(request.path, format!("{base}/discard"));
                started.send(()).unwrap();
                let (ready, changed) = &*release;
                let _guard = changed
                    .wait_while(ready.lock().unwrap(), |ready| !*ready)
                    .unwrap();
                discarded.store(true, Ordering::Release);
                (200, state(5, Value::Null).to_string())
            }
            "PUT" => {
                let body: Value = serde_json::from_str(&request.body).unwrap();
                assert_eq!(body["baseRevision"], 5);
                let mut draft = replacement(5, body["content"].as_str().unwrap());
                if body["token"].is_null() {
                    assert!(remote.lock().unwrap().is_null());
                } else {
                    assert_eq!(body["token"], SECOND);
                    draft["token"] = json!("00000000-0000-4000-8000-000000000010");
                }
                *remote.lock().unwrap() = draft.clone();
                (200, state(5, draft).to_string())
            }
            method => {
                assert_eq!(method, "GET");
                let draft = if discarded.load(Ordering::Acquire) {
                    remote.lock().unwrap().clone()
                } else {
                    server_draft(FIRST, "Edited text")
                };
                (200, state(5, draft).to_string())
            }
        }
    })
}

#[test]
fn typing_during_discard_is_retained_and_sent_on_the_new_base() {
    let (started, wait_for_discard) = mpsc::channel();
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let mock = stalled_discard_server(started, release.clone());
    let directory = DraftDirectory::new();
    let client = Service::Subspace.client(&mock);
    let session = directory.open(&client, &published());
    let draft = session.read().unwrap().unwrap();
    let current = serde_json::from_value(document(8, 5, "Newer text")).unwrap();
    let mut draft = session.rebase(&draft, &current).unwrap();
    let worker = session.clone();
    let replace = std::thread::spawn(move || deliver(&worker));
    wait_for_discard
        .recv_timeout(Duration::from_secs(8))
        .unwrap();
    draft.content = "Further typing".into();
    let (retained, wait_for_typing) = mpsc::channel();
    let editor = session.clone();
    let typing = std::thread::spawn(move || {
        retained.send(editor.retain(&draft)).unwrap();
    });
    let retained = wait_for_typing.recv_timeout(Duration::from_secs(4));
    let (ready, changed) = &*release;
    *ready.lock().unwrap() = true;
    changed.notify_one();
    typing.join().unwrap();
    assert_eq!(retained.unwrap().unwrap().base_revision, 5);
    assert_eq!(replace.join().unwrap().unwrap().content, "Further typing");
    let final_draft = session.read().unwrap().unwrap();
    assert_eq!(final_draft.content, "Further typing");
    assert_eq!(final_draft.location(), DocumentDraftLocation::Server);
}
