//! A draft stays on this computer until the service has answered its discard.

use std::sync::{
    OnceLock,
    atomic::{AtomicBool, Ordering},
};

use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::{
    DocumentDraft, DocumentDraftLocation, DocumentDraftSession, DocumentWriteError, DraftDirectory,
    FIRST, Service, published, rebase::copy_draft, remote_read, run, server_draft, state,
};
use crate::{Error, documents::DraftText};

/// A service with one draft, which does `meanwhile` before it answers a discard
/// with `status`.
fn service(status: u16, meanwhile: impl Fn() + Send + Sync + 'static) -> Mock {
    let discarded = AtomicBool::new(false);
    Mock::new(move |request| {
        if request.path == "/api/v1/me" {
            return (200, Service::Subspace.me());
        }
        if request.method == "POST" {
            meanwhile();
            discarded.store(status == 200, Ordering::Release);
        } else {
            assert_eq!(request.method, "GET");
        }
        let draft = if discarded.load(Ordering::Acquire) {
            Value::Null
        } else {
            server_draft(FIRST, "Saved here")
        };
        let status = if request.method == "POST" {
            status
        } else {
            200
        };
        (status, state(4, draft).to_string())
    })
}

/// The draft with newer text, and other text set aside, on this computer alone.
fn typed(session: &DocumentDraftSession) -> DocumentDraft {
    let mut draft = session.read().unwrap().unwrap();
    draft.set_aside.push(DraftText {
        title: "Runbook".into(),
        content: "Set aside".into(),
    });
    draft.content = "Further typing".into();
    session.retain(&draft).unwrap()
}

#[test]
fn a_key_in_another_window_finds_the_draft_until_the_service_has_answered() {
    static WINDOW: OnceLock<(DocumentDraftSession, DocumentDraft)> = OnceLock::new();
    let mock = service(400, || {
        let (window, older) = WINDOW.get().unwrap();
        assert!(matches!(
            window.retain(older),
            Err(DocumentWriteError::DraftChanged)
        ));
        assert_eq!(window.follow(older).unwrap().content, "Further typing");
    });
    let directory = DraftDirectory::new();
    let client = Service::Subspace.client(&mock);
    let window = directory.open(&client, &published());
    let mut older = window.read().unwrap().unwrap();
    older.content = "Typed in the other window".into();
    assert!(WINDOW.set((window, older)).is_ok());

    let session = directory.open(&client, &published());
    let draft = typed(&session);
    assert!(matches!(
        session.discard(&draft),
        Err(DocumentWriteError::Refused(_))
    ));
    assert_eq!(session.retained_draft().unwrap(), Some(draft));
}

#[test]
fn typing_during_a_discard_goes_on_as_the_draft() {
    static WINDOW: OnceLock<(DocumentDraftSession, DocumentDraft)> = OnceLock::new();
    let mock = service(200, || {
        let (window, newer) = WINDOW.get().unwrap();
        window.retain(newer).unwrap();
    });
    let directory = DraftDirectory::new();
    let client = Service::Subspace.client(&mock);
    let session = directory.open(&client, &published());
    let draft = typed(&session);
    let mut newer = draft.clone();
    newer.content = "Typed in the other window".into();
    let window = directory.open(&client, &published());
    assert!(WINDOW.set((window, newer)).is_ok());

    assert!(matches!(
        session.discard(&draft),
        Err(DocumentWriteError::DraftChanged)
    ));
    let kept = session.retained_draft().unwrap().unwrap();
    assert_eq!(kept.content, "Typed in the other window");
    assert_eq!(kept.location(), DocumentDraftLocation::Pending);
}

#[test]
fn a_discard_without_a_sign_in_keeps_the_draft() {
    let saved = || remote_read(4, server_draft(FIRST, "Saved here"));
    let mut expired = saved();
    expired.reply = (401, json!({}));
    run(Service::Subspace, vec![saved(), expired], |client| {
        let directory = DraftDirectory::new();
        let session = directory.open(&client, &published());
        let draft = typed(&session);
        assert!(matches!(
            session.discard(&draft),
            Err(DocumentWriteError::Read(Error::SignInNeeded))
        ));
        assert_eq!(session.retained_draft().unwrap(), Some(draft));
    });
}

/// Quitting meanwhile can at worst bring a draft back, for the person to discard
/// again. Were its file removed first, text could be gone for good.
#[test]
fn discard_clears_the_local_copy_after_the_service_has_answered() {
    let directory = DraftDirectory::new();
    let restarted = DraftDirectory::new();
    let (folder, copy) = (directory.0.clone(), restarted.0.clone());
    let mock = service(200, move || copy_draft(&folder, &copy));
    let client = Service::Subspace.client(&mock);
    let session = directory.open(&client, &published());
    let draft = session.read().unwrap().unwrap();
    session.discard(&draft).unwrap();
    assert_eq!(session.retained_draft().unwrap(), None);

    let session = restarted.open(&client, &published());
    assert!(session.retained_draft().unwrap().is_some(), "still there");
    // The service has no such draft now, so this one ends here too.
    assert_eq!(session.read().unwrap(), None);
    assert_eq!(session.retained_draft().unwrap(), None);
}
