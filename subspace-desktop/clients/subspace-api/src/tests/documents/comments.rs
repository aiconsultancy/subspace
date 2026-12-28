use serde_json::{Value, json};

use super::{DOCUMENT, Exchange, SHARED, Service, capability, core, run};
use crate::{
    Error, PageRequest,
    documents::{DocumentCommentTarget, DocumentPassage, DocumentWriteError},
};

const FEATURE: &str = "documentComments";
const ROOT: &str = "00000000-0000-4000-8000-000000000011";
const REPLY: &str = "00000000-0000-4000-8000-000000000012";

fn thread(id: &str, parent: Option<&str>) -> Value {
    json!({
        "id": id, "documentId": DOCUMENT, "parentCommentId": parent, "passage":null,
        "body":"Text", "version":1, "actualAuthor":{
            "userId":"reader","displayName":"Example Reader","isFormerMember":false,"kind":"human"
        },
        "createdAt":"2026-01-03T11:00:00Z", "editedAt":null, "deletedAt":null,
        "resolved":false, "resolvedBy":null, "resolvedAt":null, "replyCount":0, "hasReplies":false,
        "mentions":[]
    })
}

fn comments_path() -> String {
    format!("/documents/{DOCUMENT}/comments")
}

fn post(body: Value, response: (u16, Value)) -> Exchange {
    Exchange::write("POST", comments_path(), body, response)
}

#[test]
fn roots_and_replies_can_be_paged() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let root = thread(ROOT, None);
        let reply = thread(REPLY, Some(ROOT));
        exchanges.extend([
            Exchange::get(
                comments_path(),
                &[("limit", "50")],
                json!({"items":[root],"nextCursor":"roots"}),
            ),
            Exchange::get(
                comments_path(),
                &[("limit", "50"), ("cursor", "roots")],
                json!({"items":[]}),
            ),
            Exchange::get(
                format!("/documents/{DOCUMENT}/comments/{ROOT}/replies"),
                &[("limit", "50"), ("cursor", "replies")],
                json!({"items":[reply]}),
            ),
        ]);
        run(service, exchanges, |client| {
            let mut page = PageRequest::default();
            let roots = client.document_comments(DOCUMENT, None, &page).unwrap();
            assert_eq!(roots.items[0].id, ROOT);
            page.cursor = roots.next_cursor;
            assert!(
                client
                    .document_comments(DOCUMENT, None, &page)
                    .unwrap()
                    .items
                    .is_empty()
            );
            page.cursor = Some("replies".into());
            let replies = client
                .document_comments(DOCUMENT, Some(ROOT), &page)
                .unwrap();
            assert_eq!(replies.items[0].parent_comment_id.as_deref(), Some(ROOT));
            assert_eq!(replies.items[0].id, REPLY);
        });
    }
}

#[test]
fn comments_can_be_unanchored_anchored_or_a_reply() {
    let passage = DocumentPassage::new(1, "quoted", "A ", " word");
    let wire = json!({"revisionNumber":1,"quote":"quoted","before":"A ","after":" word"});
    let mut anchored = thread(ROOT, None);
    anchored["passage"] = wire.clone();
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        exchanges.extend([
            post(
                json!({"body":"Text","parentCommentId":null}),
                (201, thread(ROOT, None)),
            ),
            post(
                json!({"body":"Text","parentCommentId":null,"passage":wire}),
                (201, anchored.clone()),
            ),
            post(
                json!({"body":"Text","parentCommentId":ROOT}),
                (201, thread(REPLY, Some(ROOT))),
            ),
        ]);
        run(service, exchanges, |client| {
            for target in [
                DocumentCommentTarget::Document,
                DocumentCommentTarget::Passage(&passage),
                DocumentCommentTarget::ReplyTo(ROOT),
            ] {
                let comment = client
                    .post_document_comment(DOCUMENT, "Text", target)
                    .unwrap();
                assert_eq!(
                    comment.passage.is_some(),
                    matches!(target, DocumentCommentTarget::Passage(_))
                );
                assert_eq!(
                    comment.parent_comment_id.is_some(),
                    matches!(target, DocumentCommentTarget::ReplyTo(_))
                );
            }
        });
    }
}

fn delete(path: &str) -> Exchange {
    let mut tombstone = thread(ROOT, None);
    tombstone["deletedAt"] = json!("2026-01-03T11:00:00Z");
    tombstone["body"] = json!("");
    Exchange::write(
        "POST",
        format!("{path}/delete"),
        json!({"version":1}),
        (200, tombstone),
    )
}

#[test]
fn edits_deletion_and_resolution_use_the_comment_version() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let path = format!("/documents/{DOCUMENT}/comments/{ROOT}");
        let mut edited = thread(ROOT, None);
        edited["body"] = json!("Edited\nText");
        exchanges.push(Exchange::write(
            "PUT",
            &path,
            json!({"version":1,"body":"Edited\nText"}),
            (200, edited),
        ));
        for resolved in [true, false] {
            let mut reply = thread(ROOT, None);
            reply["resolved"] = json!(resolved);
            exchanges.push(Exchange::write(
                "PUT",
                format!("{path}/resolution"),
                json!({"version":1,"resolved":resolved}),
                (200, reply),
            ));
        }
        exchanges.push(delete(&path));
        run(service, exchanges, |client| {
            assert_eq!(
                client
                    .edit_document_comment(DOCUMENT, ROOT, 1, "Edited\r\nText")
                    .unwrap()
                    .body,
                "Edited\nText"
            );
            for resolved in [true, false] {
                assert_eq!(
                    client
                        .resolve_document_comment(DOCUMENT, ROOT, 1, resolved)
                        .unwrap()
                        .resolved,
                    resolved
                );
            }
            assert!(
                client
                    .delete_document_comment(DOCUMENT, ROOT, 1)
                    .unwrap()
                    .deleted_at
                    .is_some()
            );
        });
    }
}

#[test]
fn follows_and_unfollows_with_the_same_subscription_shape_as_issues() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let mut document = core::document(1, 1, "Text");
        document["subscription"] = json!({"subscribed":true,"explicitChoice":false});
        exchanges.push(Exchange::get(
            format!("/documents/{DOCUMENT}"),
            &[],
            document,
        ));
        for subscribed in [true, false] {
            exchanges.push(Exchange::write(
                "PUT",
                format!("/documents/{DOCUMENT}/subscription"),
                json!({"subscribed":subscribed}),
                (
                    200,
                    json!({"documentId":DOCUMENT,"subscribed":subscribed,"explicitChoice":true}),
                ),
            ));
        }
        run(service, exchanges, |client| {
            assert!(client.supports_document_comments().unwrap());
            assert!(
                client
                    .read_core_document(DOCUMENT)
                    .unwrap()
                    .subscription
                    .unwrap()
                    .subscribed
            );
            for subscribed in [true, false] {
                let state = client
                    .set_document_subscription(DOCUMENT, subscribed)
                    .unwrap();
                assert_eq!(state.subscribed, subscribed);
                assert!(state.explicit_choice);
            }
        });
    }
}

#[test]
fn a_stale_comment_a_refusal_and_an_unconfirmed_post_are_distinct() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let body = json!({"body":"Text","parentCommentId":null});
        exchanges.extend([
            Exchange::write(
                "PUT",
                format!("/documents/{DOCUMENT}/comments/{ROOT}"),
                json!({"body":"Text","version":1}),
                (409, json!({"currentVersion":2,"detail":"Stale"})),
            ),
            post(body.clone(), (403, json!({"detail":"Read only"}))),
            post(body, (0, Value::Null)),
        ]);
        run(service, exchanges, |client| {
            let stale = client
                .edit_document_comment(DOCUMENT, ROOT, 1, "Text")
                .unwrap_err();
            assert!(stale.is_conflict());
            assert!(matches!(
                stale,
                DocumentWriteError::Refused(refusal) if refusal.detail.as_deref() == Some("Stale")
            ));
            assert!(
                matches!(client.post_document_comment(DOCUMENT, "Text", DocumentCommentTarget::Document),
                Err(DocumentWriteError::Refused(refusal)) if refusal.status.as_u16() == 403)
            );
            assert!(matches!(
                client.post_document_comment(DOCUMENT, "Text", DocumentCommentTarget::Document),
                Err(DocumentWriteError::Unconfirmed)
            ));
        });
    }
}

#[test]
fn missing_comment_feature_hides_conversation_and_following() {
    for service in [Service::Older, Service::ProjectsOnly, Service::Nett] {
        run(service, capability(service, &[]), |client| {
            assert!(!client.supports_document_comments().unwrap());
            assert!(matches!(
                client.document_comments(DOCUMENT, None, &PageRequest::default()),
                Err(Error::Unsupported)
            ));
            assert!(matches!(
                client.set_document_subscription(DOCUMENT, true),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
        });
    }
}

#[test]
fn passage_prefers_context_then_a_unique_quote_and_returns_source_byte_offsets() {
    let passage = DocumentPassage::new(1, "λ\n🪁", "A ", " word");
    let content = "λ\r\n🪁 first\rA λ\r\n🪁 word";
    let located = passage.locate(content).unwrap();
    assert_eq!(located.start, content.rfind('λ').unwrap());
    assert_eq!(&content[located], "λ\r\n🪁");
    let edited = "B λ\r🪁 word";
    assert_eq!(&edited[passage.locate(edited).unwrap()], "λ\r🪁");
    assert_eq!(passage.locate("λ\n🪁 first\nλ\n🪁 later"), None);
    assert_eq!(passage.locate("The passage was removed."), None);
    assert_eq!(DocumentPassage::new(1, "aa", "", "").locate("aaa"), None);
}
