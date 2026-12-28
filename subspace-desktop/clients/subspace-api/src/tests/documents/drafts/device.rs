use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use serde_json::{Value, json};
use subspace_framework::client_test_support::Mock;

use super::super::{Exchange, ORG, SHARED, TITLE, TYPE};
use super::{
    DOCUMENT, DocumentDraft, DocumentDraftLocation, DocumentWriteError, DraftDirectory, Service,
    document, missing_route, published, read_document, remote_read, run, save,
};
use crate::Error;

fn save_device(service: Service, version: u32, revision: u32, reply: (u16, Value)) -> Exchange {
    let mut body = json!({"title":TITLE, "content":"Local edit", "version":version});
    if service == Service::Nett {
        body["baseRevisionNumber"] = json!(revision);
    }
    Exchange::write("PUT", format!("/documents/{DOCUMENT}"), body, reply)
}

#[test]
fn device_drafts_keep_edits_and_rebase_after_a_real_revision_conflict() {
    for service in SHARED {
        run(
            service,
            vec![
                read_document(document(8, 5, "Newer text")),
                read_document(document(9, 6, "Yet newer text")),
                read_document(document(9, 6, "Yet newer text")),
                save_device(
                    service,
                    9,
                    6,
                    (200, json!({"document":document(10, 7, "Local edit")})),
                ),
            ],
            |client| {
                let directory = DraftDirectory::new();
                let mut basis = published();
                basis.home.as_mut().unwrap().kind = crate::documents::DocumentHomeKind::Initiative;
                let session = directory.open(&client, &basis);
                let mut edit = DocumentDraft::new(&basis);
                edit.content = "Local edit".into();
                let draft = save(&session, &edit).unwrap();
                assert_eq!(draft.location(), DocumentDraftLocation::Device);
                let DocumentWriteError::Conflict { current } =
                    session.publish(&mut draft.clone()).unwrap_err()
                else {
                    panic!("expected the newer document");
                };
                assert_eq!(current.content, "Newer text");
                let rebased = session.rebase(&draft, &current).unwrap();
                assert_eq!(rebased.base_revision, 5);
                let DocumentWriteError::Conflict { current } =
                    session.publish(&mut rebased.clone()).unwrap_err()
                else {
                    panic!("expected the latest revision");
                };
                assert_eq!(current.content, "Yet newer text");
                let retained = session.read().unwrap().unwrap();
                assert_eq!(retained.content, "Local edit");
                let rebased = session.rebase(&retained, &current).unwrap();
                assert_eq!(rebased.base_revision, 6);
                assert_eq!(rebased.content, "Local edit");
                assert_eq!(session.publish(&mut rebased.clone()).unwrap(), 7);
                assert!(session.read().unwrap().is_none());
            },
        );
    }
}

#[test]
fn device_publication_preserves_a_type_only_change() {
    let mut current = document(8, 4, "Published");
    current["documentType"] = json!({"id":TYPE, "name":"Runbook", "isActive":true});
    let mut saved = current.clone();
    saved["version"] = json!(9);
    saved["revisionNumber"] = json!(5);
    saved["content"] = json!("Local edit");
    for service in SHARED {
        run(
            service,
            vec![
                read_document(document(7, 4, "Published")),
                save_device(service, 7, 4, (409, json!({}))),
                read_document(current.clone()),
                save_device(service, 8, 4, (200, json!({"document":saved}))),
            ],
            |client| {
                let directory = DraftDirectory::new();
                let mut basis = published();
                basis.home = None;
                let session = directory.open(&client, &basis);
                let mut edit = DocumentDraft::new(&basis);
                edit.content = "Local edit".into();
                let draft = save(&session, &edit).unwrap();
                assert_eq!(session.publish(&mut draft.clone()).unwrap(), 5);
                assert!(session.read().unwrap().is_none());
            },
        );
    }
}

#[test]
fn a_device_publish_with_a_lost_reply_is_recognised_after_reopen() {
    for service in SHARED {
        run(
            service,
            vec![
                read_document(document(7, 4, "Published")),
                save_device(service, 7, 4, (0, Value::Null)),
                read_document(document(8, 5, "Local edit")),
            ],
            |client| {
                let directory = DraftDirectory::new();
                let mut basis = published();
                basis.home = None;
                {
                    let session = directory.open(&client, &basis);
                    let mut edit = DocumentDraft::new(&basis);
                    edit.content = "Local edit".into();
                    let draft = save(&session, &edit).unwrap();
                    assert!(!draft.maybe_published());
                    assert!(matches!(
                        session.publish(&mut draft.clone()),
                        Err(DocumentWriteError::Unconfirmed)
                    ));
                }
                let session = directory.open(&client, &basis);
                let draft = session.read().unwrap().unwrap();
                assert_eq!(draft.content, "Local edit");
                assert!(draft.maybe_published());
                assert_eq!(session.publish(&mut draft.clone()).unwrap(), 5);
                assert!(session.read().unwrap().is_none());
            },
        );
    }
}

#[test]
fn a_missing_draft_route_falls_back_to_device_and_an_older_api_has_no_editor() {
    run(Service::ProjectsOnly, vec![missing_route()], |client| {
        let directory = DraftDirectory::new();
        let session = directory.open(&client, &published());
        let mut edit = DocumentDraft::new(&published());
        edit.content = "Keep this locally".into();
        let draft = save(&session, &edit).unwrap();
        assert_eq!(draft.location(), DocumentDraftLocation::Device);
        assert_eq!(session.read().unwrap(), Some(draft.clone()));
        session.discard(&draft).unwrap();
    });
    run(Service::Older, vec![], |client| {
        let directory = DraftDirectory::new();
        assert!(matches!(
            client.open_document_draft_at(&published(), None, directory.0.clone()),
            Err(DocumentWriteError::Read(Error::Unsupported))
        ));
        assert!(!directory.0.exists());
    });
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

#[test]
fn an_editor_from_a_retired_account_cannot_read_or_change_a_draft() {
    use crate::{NativeLease, native::test_lease};

    run(Service::Subspace, vec![], |mut client| {
        test_lease::set(Some(21));
        client.native_lease = Some(NativeLease(Some(21)));
        let directory = DraftDirectory::new();
        let mut basis = published();
        basis.home = None;
        let editor = directory.open(&client, &basis);
        let draft = save(&editor, &DocumentDraft::new(&basis)).unwrap();

        test_lease::set(Some(22));
        let read = editor.read().unwrap_err();
        let retain = editor.retain(&draft).unwrap_err();
        let publish = editor.publish(&mut draft.clone()).unwrap_err();
        let discard = editor.discard(&draft).unwrap_err();
        test_lease::set(None);
        for error in [read, retain, publish, discard] {
            assert!(matches!(
                error,
                DocumentWriteError::Read(Error::SignInNeeded)
            ));
        }
    });
}

#[test]
fn losing_a_project_route_keeps_the_text_and_base_for_device_publication() {
    use super::{FIRST, remote_error, server_draft};

    for (missing, no_host, pending) in [
        (missing_route(), false, false),
        (remote_error(501), false, true),
        (missing_route(), true, true),
    ] {
        let saved = if pending {
            "Earlier edit"
        } else {
            "Local edit"
        };
        let mut exchanges = vec![remote_read(4, server_draft(FIRST, saved))];
        if !no_host {
            exchanges.push(missing);
        }
        exchanges.extend([
            read_document(document(7, 4, "Published")),
            save_device(
                Service::Subspace,
                7,
                4,
                (200, json!({"document":document(8, 5, "Local edit")})),
            ),
        ]);
        run(Service::Subspace, exchanges, |client| {
            let directory = DraftDirectory::new();
            let mut basis = published();
            let session = directory.open(&client, &basis);
            let mut draft = session.read().unwrap().unwrap();
            if pending {
                draft.content = "Local edit".into();
                session.retain(&draft).unwrap();
            }
            if no_host {
                basis.home = None;
            }
            let reopened = directory.open(&client, &basis);
            let draft = reopened.read().unwrap().unwrap();
            assert_eq!(draft.location(), DocumentDraftLocation::Device);
            assert_eq!(draft.base_revision, 4);
            assert_eq!(draft.content, "Local edit");
            assert_eq!(reopened.publish(&mut draft.clone()).unwrap(), 5);
        });
    }
}

#[test]
fn a_stale_discard_keeps_newer_local_typing() {
    run(Service::Subspace, vec![], |client| {
        let directory = DraftDirectory::new();
        let mut basis = published();
        basis.home = None;
        let editor = directory.open(&client, &basis);
        let old = editor.retain(&DocumentDraft::new(&basis)).unwrap();
        let mut edit = old.clone();
        edit.content = "Further typing".into();
        let newer = editor.retain(&edit).unwrap();
        assert!(matches!(
            editor.discard(&old),
            Err(DocumentWriteError::DraftChanged)
        ));
        assert_eq!(editor.retained_draft().unwrap(), Some(newer));
    });
}
