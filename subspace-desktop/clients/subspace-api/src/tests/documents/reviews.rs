use super::{DOCUMENT, Exchange, SHARED, Service, capability, run};
use crate::{
    Error,
    documents::{
        DocumentWriteError, DraftText,
        reviews::{ReviewAction, Status},
    },
};
use serde_json::{Value, json};

fn state(status: &str) -> Value {
    json!({
        "policy":{"version":1,"mode":"home-managers","reviewerIds":[],"canManage":false},
        "draft":{"number":4,"title":"Trial","content":"On Friday","baseVersion":8,"status":status,
            "feedback":null,"passage":null},
        "canEdit":true,"canReview":status=="in-review"
    })
}

#[test]
fn shared_snapshots_and_verdicts_use_exact_versions_on_both_services() {
    for service in SHARED {
        let mut calls = capability(service, &["documentReviews"]);
        let reviews = format!("/documents/{DOCUMENT}/review-requests");
        let verdict = format!("{reviews}/verdicts");
        let mut returned = state("changes-requested");
        returned["draft"]["feedback"] = json!("Check the date");
        returned["draft"]["passage"] = json!({"quote":"Friday","before":"On ","after":""});
        calls.extend([
            Exchange::write("POST",format!("/documents/{DOCUMENT}/drafts"),
                json!({"version":8,"draftNumber":3,"title":"Trial","content":"On Friday"}),(200,state("draft"))),
            Exchange::write("POST",reviews.clone(),json!({"draftNumber":4}),(200,state("in-review"))),
            Exchange::get(reviews,&[],state("in-review")),
            Exchange::write("POST",verdict.clone(),json!({"draftNumber":4,"decision":"request-changes","feedback":"Check the date","passage":{"quote":"Friday"}}),(200,returned)),
            Exchange::write("POST",verdict,json!({"draftNumber":4,"decision":"approve"}),(409,json!({"detail":"Draft changed."}))),
        ]);
        run(service, calls, |client| {
            let text = DraftText {
                title: "Trial".into(),
                content: "On Friday".into(),
            };
            let draft = client
                .update_document_review(DOCUMENT, 3, ReviewAction::Share { version: 8, text })
                .unwrap()
                .draft
                .unwrap();
            assert_eq!(draft.number, 4);
            client
                .update_document_review(DOCUMENT, 4, ReviewAction::Request)
                .unwrap();
            let review = client.document_review(DOCUMENT).unwrap().unwrap();
            assert!(review.can_review);
            assert_eq!(review.draft.unwrap().status, Status::InReview);
            let change = ReviewAction::RequestChanges {
                feedback: "Check the date".into(),
                quote: "Friday".into(),
            };
            let sent = client
                .update_document_review(DOCUMENT, 4, change)
                .unwrap()
                .draft
                .unwrap();
            assert_eq!(sent.passage.unwrap().quote, "Friday");
            assert!(
                client
                    .update_document_review(DOCUMENT, 4, ReviewAction::Approve)
                    .unwrap_err()
                    .is_conflict()
            );
        });
    }
}

#[test]
fn a_service_without_reviews_gets_no_review_requests() {
    for service in [Service::Older, Service::ProjectsOnly, Service::Nett] {
        run(service, capability(service, &[]), |client| {
            assert!(client.document_review(DOCUMENT).unwrap().is_none());
            assert!(matches!(
                client.update_document_review(DOCUMENT, 1, ReviewAction::Approve),
                Err(DocumentWriteError::Read(Error::Unsupported))
            ));
        });
    }
}
