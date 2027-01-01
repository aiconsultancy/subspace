//! A draft on this computer shows only to the person whose it is.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use serde_json::json;
use subspace_framework::client_test_support::Mock;

use super::super::{ORG, SHARED};
use super::{DocumentDraft, DocumentWriteError, DraftDirectory, Service, published, save};
use crate::Error;

#[test]
fn a_sign_in_that_has_ended_opens_no_private_draft() {
    let ended = Arc::new(AtomicBool::new(false));
    let refuses = ended.clone();
    let mock = Mock::new(move |_| {
        if refuses.load(Ordering::Acquire) {
            return (401, "{}".into());
        }
        let me =
            json!({"userId":"me", "kind":"human", "displayName":"Ada", "features":["documents"]});
        (200, me.to_string())
    });
    let client = Service::Subspace.client(&mock);
    let _stream = client.open_stream();
    let directory = DraftDirectory::new();
    let open = || client.open_document_draft_at(&published(), None, directory.0.clone());
    assert!(client.supports_core_documents().unwrap());
    assert!(open().is_ok());
    ended.store(true, Ordering::Release);
    assert!(matches!(
        open(),
        Err(DocumentWriteError::Read(Error::SignInNeeded))
    ));
}

#[test]
fn changing_account_on_the_same_server_does_not_expose_a_device_draft() {
    for service in SHARED {
        let directory = DraftDirectory::new();
        let user = Arc::new(AtomicBool::new(false));
        let other = user.clone();
        let mock = Mock::new(move |request| {
            assert!(matches!(
                request.path.as_str(),
                "/api/v1/me" | "/api/v1/auth/context"
            ));
            let id = if other.load(Ordering::Acquire) {
                "member-2"
            } else {
                "member-1"
            };
            (200, json!({"userId":id, "kind":"human", "displayName":"Example", "features":["documents"]}).to_string())
        });
        let mut basis = published();
        basis.home = None;
        let first = directory.open(&service.client(&mock), &basis);
        let mut edit = DocumentDraft::new(&basis);
        edit.content = "Private edit".into();
        save(&first, &edit).unwrap();
        user.store(true, Ordering::Release);
        let second = directory.open(&service.client(&mock), &basis);
        assert!(second.read().unwrap().is_none());
        user.store(false, Ordering::Release);
        let renewed = directory.open(&service.client(&mock), &basis);
        assert_eq!(renewed.read().unwrap().unwrap().content, "Private edit");
        let mut another_org = basis.clone();
        another_org.org_id = format!("{ORG}-other");
        if service == Service::Nett {
            assert!(matches!(
                service.client(&mock).open_document_draft_at(
                    &another_org,
                    None,
                    directory.0.clone()
                ),
                Err(DocumentWriteError::Read(Error::NotFound))
            ));
        } else {
            assert!(
                directory
                    .open(&service.client(&mock), &another_org)
                    .read()
                    .unwrap()
                    .is_none()
            );
        }
    }
}
