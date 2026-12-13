use gpui_kit::TestAppContext;

use super::{
    ADD, EvidenceFixture, ISSUE, PATH, SUBMIT, click, click_detail_control, fields, fixture,
    has_count, open, settle_board, wait_for_evidence,
};

#[gpui_kit::test]
fn a_lost_add_reply_keeps_the_draft_and_checks_evidence(cx: &mut TestAppContext) {
    let response = EvidenceFixture {
        drop_add_reply: true,
        ..Default::default()
    };
    assert_eq!(uncertain_add_requests(cx, response), 1);
}

#[gpui_kit::test]
fn a_malformed_created_reply_keeps_the_draft_and_checks_evidence(cx: &mut TestAppContext) {
    let response = EvidenceFixture {
        malformed_add_reply: true,
        ..Default::default()
    };
    assert_eq!(uncertain_add_requests(cx, response), 1);
}

#[gpui_kit::test]
fn a_gateway_timeout_retries_the_same_add_and_recovers_the_first_entry(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        gateway_add_reply: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(1));
    assert_unconfirmed(&board, cx);
    fields(
        &board,
        cx,
        "Changed outside the locked controls",
        "Changed note",
    );
    wait_for_evidence(&board, cx);
    let before_retry = api.mock.requests().len();
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    let requests = api.mock.requests();
    let retry = requests[before_retry..]
        .iter()
        .find(|r| r.path.starts_with(PATH))
        .unwrap();
    assert_eq!(retry.method, "POST");
    let attempts: Vec<_> = requests
        .iter()
        .filter(|r| r.method == "POST" && r.path == PATH)
        .map(|r| serde_json::from_str::<serde_json::Value>(&r.body).unwrap())
        .collect();
    assert_eq!(attempts.len(), 2);
    assert!(attempts[0]["idempotencyKey"].is_string());
    assert_eq!(attempts[0], attempts[1]);
    assert!(state.lock().unwrap().added_row.is_none());
}

// qual:test_helper
pub(in crate::issue_evidence) fn assert_unconfirmed(
    board: &gpui_kit::Entity<crate::Issues>,
    cx: &mut gpui_kit::VisualTestContext,
) {
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(dialog.fields_locked());
        assert_eq!(
            dialog.notice.as_deref(),
            Some("This evidence may already be saved")
        );
    });
}

// qual:test_helper
fn uncertain_add_requests(cx: &mut TestAppContext, response: EvidenceFixture) -> usize {
    let (api, _) = fixture(response);
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(1));
    assert_unconfirmed(&board, cx);
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert_eq!(
            dialog.form.draft().unwrap().title.read(cx).value().as_ref(),
            "Playback"
        );
    });
    api.mock
        .requests()
        .iter()
        .filter(|request| request.method == "POST")
        .count()
}

#[gpui_kit::test]
fn a_removed_add_replay_offers_a_new_key_and_keeps_other_uploads(cx: &mut TestAppContext) {
    use super::super::uploads::paste;
    let (api, state) = fixture(EvidenceFixture {
        row: Some(super::entry("entry-a", "Other evidence", &[], 0)),
        upload_refused: Some(503),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, super::super::EDIT);
    paste(cx);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board.issue_evidence.writes.uploads.stopped(ISSUE).count() == 1
    });
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    state.lock().unwrap().gateway_add_reply = true;
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(2));
    assert_unconfirmed(&board, cx);
    state.lock().unwrap().added_row = None;
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .is_some_and(|dialog| matches!(dialog.phase, super::Submission::AddAgain(_)))
    });
    assert_eq!(
        crate::tests::label(cx, SUBMIT).as_deref(),
        Some("Add as new evidence")
    );
    click(cx, SUBMIT);
    has_count(&board, cx, 2);
    assert_add_replay_requests(&api);
    cx.update(|_, cx| {
        assert_eq!(
            board
                .read(cx)
                .issue_evidence
                .writes
                .uploads
                .stopped(ISSUE)
                .count(),
            1
        )
    });
}

// qual:test_helper
fn assert_add_replay_requests(api: &crate::tests::offline::Offline) {
    let attempts: Vec<serde_json::Value> = api
        .mock
        .requests()
        .iter()
        .filter(|request| request.method == "POST" && request.path == PATH)
        .map(|request| serde_json::from_str(&request.body).unwrap())
        .collect();
    assert_eq!(attempts.len(), 3);
    assert_eq!(attempts[0], attempts[1]);
    assert_ne!(attempts[0]["idempotencyKey"], attempts[2]["idempotencyKey"]);
    assert_eq!(attempts[0]["title"], attempts[2]["title"]);
    assert_eq!(attempts[0]["note"], attempts[2]["note"]);
}

#[gpui_kit::test]
fn a_read_only_add_replay_keeps_staged_screenshots_dismissible(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        gateway_add_reply: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "");
    super::super::uploads::paste(cx);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(1));
    assert_unconfirmed(&board, cx);

    state.lock().unwrap().row.as_mut().unwrap()["canEdit"] = serde_json::json!(false);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| !board.issue_evidence_dialog_open());
    let dismiss = "issue-evidence-dismiss-upload:0";
    assert!(super::has(cx, dismiss));
    assert!(!super::has(cx, "issue-evidence-retry-upload:0"));
    board.update(cx, |board, cx| board.read_issue_evidence(cx));
    wait_for_evidence(&board, cx);
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert_eq!(
            board
                .issue_evidence
                .writes
                .uploads
                .stopped_message(ISSUE, "entry-a")
                .as_deref(),
            Some("You can no longer change this evidence.")
        );
    });
    click_detail_control(&board, cx, dismiss);
    assert!(!super::has(cx, dismiss));
    let posts: Vec<_> = api
        .mock
        .requests()
        .into_iter()
        .filter(|request| request.method == "POST")
        .collect();
    assert_eq!(posts.len(), 2);
    assert!(posts.iter().all(|request| request.path == PATH));
}
