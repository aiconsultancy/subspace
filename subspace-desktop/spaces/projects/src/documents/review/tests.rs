//! Sharing from the private editor and reviewing a particular shared draft.

use std::time::Duration;

use gpui_kit::{Entity, TestAppContext, VisualTestContext, px, size, test::TestWindowExt as _};
use serde_json::{Value, json};
use subspace_framework::dashboard::icon_button::IconButtonSize;

use crate::{
    Projects,
    documents::tests::{
        click, open_served,
        service::{Kind, SHARED, Service},
        shows,
    },
    view::tests::{Page, settle, wide},
};

fn serving(kind: Kind, draft: Value) -> Service {
    let service = Service::start(kind);
    service.record().features.push("documentReviews");
    service.record().shared_draft = draft;
    service
}

fn in_review(number: u32, text: &str) -> Value {
    json!({
        "number":number, "baseVersion":2, "status":"in-review",
        "author":"mira", "title":"Release", "content":text
    })
}

fn opened(cx: &mut TestAppContext) -> (Entity<Projects>, &mut VisualTestContext) {
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    // Leave room for the feedback form below the comparison.
    view.simulate_resize(size(px(1200.), px(900.)));
    open_served(&board, view);
    (board, view)
}

#[gpui_kit::test]
fn a_service_without_reviews_keeps_direct_publication(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (_board, view) = opened(cx);
    click("document-edit", view);
    assert!(shows("document-draft-publish", view));
    assert!(!shows("document-draft-share", view));
    assert!(!shows("document-review-compare", view));
}

#[gpui_kit::test]
fn sharing_and_requesting_review_leave_the_private_draft_open(cx: &mut TestAppContext) {
    let service = serving(Kind::Subspace, Value::Null);
    let (board, view) = opened(cx);
    click("document-edit", view);
    assert!(!shows("document-draft-publish", view));
    view.simulate_input("Wait for Friday. ");
    settle(view);
    view.executor().advance_clock(Duration::from_secs(1));
    settle(view);
    let private = service.record().draft.as_ref().unwrap().content.clone();
    assert!(private.contains("Wait for Friday."));
    click("document-draft-share", view);
    assert_eq!(service.record().shared_draft["content"], private);
    click("document-review-request", view);
    assert!(shows("document-draft", view));
    assert!(!shows("document-review-request", view));
    board.update(view, |board, cx| {
        assert!(!board.documents.open.active().unwrap().can_share_draft(cx));
        board.share_draft(cx);
    });
    settle(view);
    {
        let mut record = service.record();
        assert_eq!(record.shared_draft["status"], "in-review");
        assert_eq!(record.draft.as_ref().unwrap().content, private);
        assert_eq!(record.revisions.len(), 2);
        record.shared_draft["status"] = json!("changes-requested");
        record.shared_draft["feedback"] = json!("Change the date.");
    }
    board.update(view, |board, cx| board.refresh_pages(cx));
    settle(view);
    assert!(shows("document-draft", view));
    board.read_with(view, |board, cx| {
        let tab = board.documents.open.active().unwrap();
        assert!(!tab.can_share_draft(cx));
        let draft = tab.review.state.as_ref().unwrap().draft.as_ref().unwrap();
        assert_eq!(draft.feedback.as_deref(), Some("Change the date."));
    });
}

#[gpui_kit::test]
fn approval_publishes_only_the_compared_draft(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, in_review(7, "Release on Friday."));
        let (_board, view) = opened(cx);
        assert!(!shows("document-review-approve", view));
        click("document-review-compare", view);
        assert!(shows("document-comparison-legend", view));
        service.record().shared_draft = in_review(8, "Release on Monday.");
        click("document-review-approve", view);
        assert_eq!(service.record().revisions.len(), 2);
        assert!(!shows("document-comparison-page", view));
        assert!(!shows("document-review-approve", view));

        click("document-review-compare", view);
        view.update(|window, _| {
            let button = window.find("document-review-approve");
            assert_eq!(button.label(), Some("Approve and publish draft 8"));
        });
        click("document-review-approve", view);
        assert!(shows("document-revision:3", view));
        assert!(!shows("document-review-compare", view));
        assert_eq!(service.record().revisions[2].1, "Release on Monday.");
    }
}

#[gpui_kit::test]
fn a_refused_verdict_keeps_feedback_and_passage_for_the_same_draft(cx: &mut TestAppContext) {
    let service = serving(Kind::Subspace, in_review(7, "Release on Friday."));
    let (board, view) = opened(cx);
    click("document-review-compare", view);
    click("document-review-feedback", view);
    assert!(!shows("document-review-approve", view));
    board.update_in(view, |board, window, cx| {
        let panel = &board.documents.open.active().unwrap().review;
        let inputs = panel.response.as_ref().unwrap();
        inputs.feedback.update(cx, |input, cx| {
            input.set_value("Check the date", window, cx)
        });
        inputs
            .quote
            .update(cx, |input, cx| input.set_value("Thursday", window, cx));
    });
    settle(view);
    board.update(view, |board, cx| {
        let tab = board.documents.open.active_mut().unwrap();
        tab.review.error = Some("Timed out.".into());
        assert!(!tab.review_ready());
        assert!(tab.review.comparing());
        cx.notify();
    });
    settle(view);
    assert!(shows("document-review-send", view));
    assert!(shows("document-comparison-legend", view));
    click("document-review-retry", view);
    assert!(!shows("document-review-retry", view));
    service.record().refusal = Some((409, json!({"detail":"Passage not found."})));
    click("document-review-send", view);
    assert!(shows("document-review-send", view));
    board.read_with(view, |board, cx| {
        let tab = board.documents.open.active().unwrap();
        assert!(tab.error.is_some());
        let inputs = tab.review.response.as_ref().unwrap();
        assert_eq!(inputs.feedback.read(cx).value().as_ref(), "Check the date");
        assert_eq!(inputs.quote.read(cx).value().as_ref(), "Thursday");
    });
    service.record().shared_draft = in_review(8, "Changed while reviewing.");
    click("document-review-send", view);
    assert!(shows("document-review-copy", view));
    assert!(!shows("document-review-send", view));
    click("document-review-discard", view);
    assert!(!shows("document-review-copy", view));
    assert_eq!(service.record().revisions.len(), 2);
}

#[gpui_kit::test]
fn pasting_the_heading_with_a_repeated_line_identifies_the_passage(cx: &mut TestAppContext) {
    use gpui_kit::{ClipboardItem, component::input::Paste};

    let passage = "## Production\nRestart the service.";
    let draft = format!("## Staging\nRestart the service.\n\n{passage}");
    let service = serving(Kind::Subspace, in_review(7, &draft));
    let (board, view) = opened(cx);
    view.simulate_resize(size(px(1200.), px(1200.)));
    click("document-review-compare", view);
    click("document-review-feedback", view);
    click("document-review-markdown", view);
    assert_eq!(
        view.read_from_clipboard().and_then(|item| item.text()),
        Some(draft)
    );
    board.update_in(view, |board, window, cx| {
        let panel = &board.documents.open.active().unwrap().review;
        let inputs = panel.response.as_ref().unwrap();
        inputs.feedback.update(cx, |input, cx| {
            input.set_value("Check the timing", window, cx)
        });
        inputs.quote.update(cx, |input, cx| input.focus(window, cx));
    });
    settle(view);
    view.update(|window, cx| {
        cx.write_to_clipboard(ClipboardItem::new_string(passage.to_owned()));
        window.dispatch_action(Box::new(Paste), cx);
    });
    settle(view);
    click("document-review-send", view);
    let record = service.record();
    assert_eq!(record.shared_draft["passage"]["quote"], passage);
    assert_eq!(record.shared_draft["feedback"], "Check the timing");
}

#[gpui_kit::test]
fn moving_an_open_draft_requires_confirmation_before_publishing(cx: &mut TestAppContext) {
    let service = serving(Kind::Subspace, Value::Null);
    let (board, view) = opened(cx);
    click("document-edit", view);
    view.simulate_input("Private change. ");
    settle(view);
    {
        let mut record = service.record();
        record.home_id = "project-other";
        record.version += 1;
        record.features.retain(|name| *name != "documentReviews");
    }
    board.update(view, |board, cx| board.refresh_pages(cx));
    settle(view);
    assert!(shows("document-draft-accept-home", view));
    board.update_in(view, |board, window, cx| {
        assert!(!board.documents.open.active().unwrap().review_ready());
        board.publish_draft(window, cx);
    });
    settle(view);
    assert_eq!(service.record().revisions.len(), 2);
    click("document-draft-accept-home", view);
    assert!(!shows("document-draft-accept-home", view));
    assert!(shows("document-draft", view));
    assert!(shows("document-draft-publish", view));
}

#[gpui_kit::test]
fn a_review_timeout_can_be_retried_from_history(cx: &mut TestAppContext) {
    let _service = serving(Kind::Subspace, Value::Null);
    let (board, view) = opened(cx);
    click("document-revision:1", view);
    board.update(view, |board, cx| {
        board.documents.open.active_mut().unwrap().review.error = Some("Timed out.".into());
        cx.notify();
    });
    settle(view);
    click("document-review-retry", view);
    assert!(!shows("document-review-retry", view));
    assert!(shows("document-restore", view));
}

#[gpui_kit::test]
fn a_move_before_the_poll_stops_direct_publication(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (_board, view) = opened(cx);
    click("document-edit", view);
    view.simulate_input("Keep this private. ");
    settle(view);
    {
        let mut record = service.record();
        record.home_id = "project-other";
        record.version += 1;
    }
    click("document-draft-publish", view);
    assert_eq!(service.record().revisions.len(), 2);
    assert!(shows("document-draft-accept-home", view));
    assert!(shows("document-draft", view));
}

#[gpui_kit::test]
fn a_downgrade_keeps_only_the_reviewers_own_words(cx: &mut TestAppContext) {
    let service = serving(Kind::Subspace, in_review(7, "Release on Friday."));
    let (board, view) = opened(cx);
    click("document-review-compare", view);
    click("document-review-feedback", view);
    board.update_in(view, |board, window, cx| {
        let response = board
            .documents
            .open
            .active()
            .unwrap()
            .review
            .response
            .as_ref()
            .unwrap();
        response.feedback.update(cx, |input, cx| {
            input.set_value("Check the date", window, cx)
        });
        response
            .quote
            .update(cx, |input, cx| input.set_value("Friday", window, cx));
    });
    service
        .record()
        .features
        .retain(|name| *name != "documentReviews");
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    assert!(!shows("document-review-send", view));
    assert!(!shows("document-review-compare", view));
    click("document-review-copy", view);
    assert_eq!(
        view.read_from_clipboard().and_then(|item| item.text()),
        Some("Check the date".into())
    );
    click("document-review-discard", view);
    assert!(!shows("document-review-copy", view));
}
