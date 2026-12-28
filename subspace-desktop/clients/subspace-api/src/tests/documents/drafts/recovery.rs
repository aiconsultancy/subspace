use std::{
    sync::{
        Arc, Condvar, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc,
    },
    time::Duration,
};

use serde_json::Value;
use subspace_framework::client_test_support::Mock;

use super::{
    DocumentDraft, DocumentDraftLocation, DraftDirectory, FIRST, SECOND, Service, path, published,
    remote_read, remote_save, run, save, server_draft, state,
};

#[test]
fn a_lost_save_reply_recovers_the_token_and_keeps_further_typing() {
    run(
        Service::Subspace,
        vec![
            remote_read(4, Value::Null),
            remote_save("First edit", None, (0, Value::Null)),
            remote_read(4, server_draft(FIRST, "First edit")),
            remote_save(
                "Further typing",
                Some(FIRST),
                (200, state(4, server_draft(SECOND, "Further typing"))),
            ),
        ],
        |client| {
            let directory = DraftDirectory::new();
            let session = directory.open(&client, &published());
            let mut edit = DocumentDraft::new(&published());
            edit.content = "First edit".into();
            let mut pending = save(&session, &edit).unwrap();
            assert_eq!(pending.location(), DocumentDraftLocation::Pending);
            pending.content = "Further typing".into();
            let saved = save(&session, &pending).unwrap();
            assert_eq!(saved.location(), DocumentDraftLocation::Server);
            assert_eq!(saved.content, "Further typing");
        },
    );
}

#[test]
fn an_unsent_draft_that_is_left_gets_there_when_the_connection_returns() {
    let directory = DraftDirectory::new();
    let online = Arc::new(AtomicBool::new(false));
    let up = online.clone();
    let (saved, wait_for_save) = mpsc::channel();
    let sent = AtomicBool::new(false);
    let mock = Mock::new(move |request| {
        if request.path == "/api/v1/me" {
            return (200, Service::Subspace.me());
        }
        assert_eq!(request.path, format!("/api/v1{}", path()));
        if !up.load(Ordering::Acquire) {
            return (503, "{}".into());
        }
        if request.method == "PUT" {
            let body: Value = serde_json::from_str(&request.body).unwrap();
            assert_eq!(body["content"], "Unsent text");
            assert_eq!(body["baseRevision"], 4);
            assert!(!sent.swap(true, Ordering::AcqRel), "exactly one draft PUT");
            saved.send(()).unwrap();
        }
        let draft = if sent.load(Ordering::Acquire) {
            server_draft(FIRST, "Unsent text")
        } else {
            Value::Null
        };
        (200, state(4, draft).to_string())
    });
    {
        let client = Service::Subspace.client(&mock);
        let session = directory.open(&client, &published());
        let mut draft = DocumentDraft::new(&published());
        draft.content = "Unsent text".into();
        assert_eq!(
            save(&session, &draft).unwrap().location(),
            DocumentDraftLocation::Pending
        );
    }
    let client = Service::Subspace.client(&mock);
    let reopened = directory.open(&client, &published());
    let left = reopened.read().unwrap().unwrap();
    assert_eq!(left.content, "Unsent text");
    reopened.deliver_in_background(left);
    online.store(true, Ordering::Release);
    wait_for_save.recv_timeout(Duration::from_secs(8)).unwrap();
    assert_eq!(
        reopened.read().unwrap().unwrap().location(),
        DocumentDraftLocation::Server
    );
}

#[test]
fn text_first_kept_by_an_offline_publish_can_be_delivered_later() {
    let directory = DraftDirectory::new();
    let (saved, wait_for_save) = mpsc::channel();
    let mock = Mock::new(move |request| {
        if request.path == "/api/v1/me" {
            return (200, Service::Subspace.me());
        }
        if request.path != format!("/api/v1{}", path()) {
            return (503, "{}".into());
        }
        if request.method == "PUT" {
            saved.send(request.body.clone()).unwrap();
            return (
                200,
                state(4, server_draft(FIRST, "Unsent text")).to_string(),
            );
        }
        (200, state(4, Value::Null).to_string())
    });
    let session = directory.open(&Service::Subspace.client(&mock), &published());
    let mut edit = DocumentDraft::new(&published());
    edit.content = "Unsent text".into();
    session.publish(&mut edit).unwrap_err();
    session.deliver_in_background(edit);
    let body = wait_for_save.recv_timeout(Duration::from_secs(8)).unwrap();
    assert!(body.contains("Unsent text"));
}

#[test]
fn only_a_draft_that_is_left_as_it_was_is_delivered_unasked() {
    let mock = Mock::new(|request| {
        assert_eq!(request.path, "/api/v1/me", "typing sends nothing");
        (200, Service::Subspace.me())
    });
    let directory = DraftDirectory::new();
    let session = directory.open(&Service::Subspace.client(&mock), &published());
    let mut edit = DocumentDraft::new(&published());
    for text in ["One", "One two", "One two three"] {
        edit.content = text.into();
        let stored = session.retain(&edit).unwrap();
        // It has an editor again, which has changed it since.
        session.deliver_in_background(std::mem::replace(&mut edit, stored));
    }
    // For longer than a delivery in the background first waits.
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(mock.requests().len(), 1);
    assert_eq!(edit.location(), DocumentDraftLocation::Pending);
}

fn stalled_draft_server() -> (Mock, mpsc::Receiver<()>, Arc<(Mutex<bool>, Condvar)>) {
    let (started, wait_for_put) = mpsc::channel();
    let release = Arc::new((Mutex::new(false), Condvar::new()));
    let server_release = release.clone();
    let puts = AtomicUsize::new(0);
    let mock = Mock::new(move |request| {
        if request.path == "/api/v1/me" {
            return (200, Service::Subspace.me());
        }
        assert_eq!(request.path, format!("/api/v1{}", path()));
        if request.method == "PUT" {
            let body: Value = serde_json::from_str(&request.body).unwrap();
            if puts.fetch_add(1, Ordering::SeqCst) == 0 {
                assert_eq!(body["content"], "First edit");
                started.send(()).unwrap();
                let (ready, changed) = &*server_release;
                let _guard = changed
                    .wait_while(ready.lock().unwrap(), |ready| !*ready)
                    .unwrap();
                return (200, state(4, server_draft(FIRST, "First edit")).to_string());
            }
            assert_eq!(body["token"], FIRST);
            assert_eq!(body["content"], "Further typing");
            return (
                200,
                state(4, server_draft(SECOND, "Further typing")).to_string(),
            );
        }
        let draft = match puts.load(Ordering::Acquire) {
            0 => Value::Null,
            1 => server_draft(FIRST, "First edit"),
            _ => server_draft(SECOND, "Further typing"),
        };
        (200, state(4, draft).to_string())
    });
    (mock, wait_for_put, release)
}

#[test]
fn typing_is_retained_while_an_earlier_save_is_in_flight() {
    let directory = DraftDirectory::new();
    let (mock, wait_for_put, release) = stalled_draft_server();
    let client = Service::Subspace.client(&mock);
    let session = directory.open(&client, &published());
    let mut edit = DocumentDraft::new(&published());
    edit.content = "First edit".into();
    let mut pending = session.retain(&edit).unwrap();
    let worker = session.clone();
    let saving = std::thread::spawn(move || worker.read());
    wait_for_put.recv_timeout(Duration::from_secs(8)).unwrap();

    let (retained, wait_for_edit) = mpsc::channel();
    let editor = session.clone();
    let writer = std::thread::spawn(move || {
        pending.content = "Further typing".into();
        retained.send(editor.retain(&pending)).unwrap();
    });
    let retained = wait_for_edit.recv_timeout(Duration::from_secs(4));
    release_response(&release);
    writer.join().unwrap();
    assert_eq!(
        saving.join().unwrap().unwrap().unwrap().content,
        "Further typing"
    );
    assert_eq!(
        retained.unwrap().unwrap().location(),
        DocumentDraftLocation::Pending
    );
    let synced = session.read().unwrap().unwrap();
    assert_eq!(synced.content, "Further typing");
    assert_eq!(synced.location(), DocumentDraftLocation::Server);
}

#[test]
fn a_link_removed_during_refresh_does_not_replace_later_typing() {
    for had_draft in [true, false] {
        let (started, wait_for_read) = mpsc::channel();
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let response_gate = release.clone();
        let reads = AtomicUsize::new(0);
        let mock = Mock::new(move |request| {
            if request.path == "/api/v1/me" {
                return (200, Service::Subspace.me());
            }
            assert_eq!(request.method, "GET");
            assert_eq!(request.path, format!("/api/v1{}", path()));
            if had_draft && reads.fetch_add(1, Ordering::AcqRel) == 0 {
                return (
                    200,
                    state(4, server_draft(FIRST, "Previous edit")).to_string(),
                );
            }
            started.send(()).unwrap();
            let (ready, changed) = &*response_gate;
            let _guard = changed
                .wait_while(ready.lock().unwrap(), |ready| !*ready)
                .unwrap();
            (404, "{}".into())
        });
        let directory = DraftDirectory::new();
        let session = directory.open(&Service::Subspace.client(&mock), &published());
        let mut edit = if had_draft {
            session.read().unwrap().unwrap()
        } else {
            DocumentDraft::new(&published())
        };
        let reader = session.clone();
        let reading = std::thread::spawn(move || reader.read());
        wait_for_read.recv_timeout(Duration::from_secs(8)).unwrap();

        let (retained, wait_for_edit) = mpsc::channel();
        let writer = session.clone();
        let typing = std::thread::spawn(move || {
            edit.content = "Further typing".into();
            retained.send(writer.retain(&edit)).unwrap();
        });
        let staged = wait_for_edit.recv_timeout(Duration::from_secs(4));
        release_response(&release);
        typing.join().unwrap();
        assert_eq!(staged.unwrap().unwrap().content, "Further typing");
        let refreshed = reading.join().unwrap().unwrap().unwrap();
        assert_eq!(refreshed.location(), DocumentDraftLocation::Device);
        assert_eq!(refreshed.base_revision, 4);
        assert_eq!(session.retained_draft().unwrap(), Some(refreshed.clone()));
        assert_eq!(refreshed.content, "Further typing");
    }
}

fn release_response(gate: &(Mutex<bool>, Condvar)) {
    let (ready, changed) = gate;
    *ready.lock().unwrap() = true;
    changed.notify_one();
}
