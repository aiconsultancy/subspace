use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::Duration,
};

use gpui_kit::{TestAppContext, test::TestWindowExt as _};

use super::super::fixture::{EvidenceFixture, fixture_with};
use super::{
    ADD, ISSUE, PATH, SUBMIT, fields, has, has_count, open, paste, pick_paths, picker_paths,
    wait_for_evidence,
};
use crate::{
    issue_evidence::{EvidenceRequest, dialog::Submission},
    tests::{
        click_detail_control,
        offline::{Offline, settle_board},
    },
};

#[gpui_kit::test]
fn an_unsupported_upload_leaves_another_save_in_flight_and_pauses_its_screenshots(
    cx: &mut TestAppContext,
) {
    let (api, _) = super::fixture(EvidenceFixture {
        row: Some(super::super::entry("entry-a", "Existing evidence", &[], 0)),
        upload_refused: Some(501),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "New evidence", "Fixture note");
    paste(cx);
    paste(cx);
    board.update(cx, |board, cx| {
        let dialog = board.issue_evidence.writes.dialog.as_mut().unwrap();
        let draft = dialog.form.draft_mut().unwrap();
        let screenshot = draft.screenshots.remove(0);
        board.queue_issue_evidence_screenshots(ISSUE, "entry-a", vec![screenshot], cx);
    });
    let executor = cx.background_executor.clone();
    while upload_count(&api) == 0 {
        assert!(executor.tick(), "the first screenshot upload did not send");
    }

    // The upload replied, but its result is still waiting for the foreground.
    cx.update(|window, cx| board.update(cx, |board, cx| board.submit_issue_evidence(window, cx)));
    while cx.update(|_, cx| board.read(cx).issue_evidence.writes.writes_available()) {
        assert!(executor.tick(), "the unsupported reply did not settle");
    }
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(dialog.phase == Submission::Saving);
    });
    has_count(&board, cx, 2);
    assert!(has(cx, "issue-evidence-entry:entry-b"));
    cx.update(|window, cx| {
        let uploads = &board.read(cx).issue_evidence.writes.uploads;
        let (_, id, _) = uploads
            .stopped(ISSUE)
            .find(|(entry, _, _)| *entry == "entry-b")
            .unwrap();
        let has_action = |action| {
            window
                .try_find(format!("issue-evidence-{action}-upload:{id}"))
                .is_some()
        };
        assert!(has_action("dismiss"));
        assert!(!has_action("retry"));
    });
    assert_eq!(upload_count(&api), 1);
}

#[gpui_kit::test]
fn a_list_read_started_before_add_keeps_all_three_uploads(cx: &mut TestAppContext) {
    let (api, held, started, release) = held_read_fixture();
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Three screenshots", "");
    let directory = tempfile::tempdir().unwrap();
    pick_paths(cx, picker_paths(directory.path(), 3, false));

    let (hub, request) = cx.update(|_, cx| {
        let board = board.read(cx);
        let hub = board.hub.clone().unwrap();
        let snapshot = hub.snapshot();
        let key = board.issue_view.issue_evidence.key.clone().unwrap();
        let request = EvidenceRequest::new(key, &snapshot, &board.issue_evidence.cache);
        (hub, request)
    });
    held.store(true, Ordering::Release);
    let issue = request.key.issue.clone();
    let read =
        std::thread::spawn(move || hub.call(|client| client.issue_evidence(&issue, || true)));
    started.recv_timeout(Duration::from_secs(5)).unwrap();
    cx.update(|window, cx| window.click(SUBMIT, cx));
    let executor = cx.background_executor.clone();
    while upload_count(&api) == 0 {
        assert!(executor.tick(), "the first screenshot upload did not start");
    }

    let reads_before = evidence_reads(&api);
    release.send(()).unwrap();
    let result = read.join().unwrap();
    board.update(cx, |board, cx| {
        board.finish_issue_evidence(request, result, cx);
        assert_eq!(board.issue_evidence_count(), Some(1));
        assert!(board.evidence_pending());
    });
    let scheduler = executor.dispatcher().as_test().unwrap().scheduler();
    while evidence_reads(&api) == reads_before {
        assert!(
            scheduler.tick_background_only(),
            "the replacement GET was not sent"
        );
    }
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_images("entry-a")
            .is_some_and(|images| images.len() == 3)
    });
    wait_for_evidence(&board, cx);
    assert_eq!(upload_count(&api), 3);
}

fn evidence_reads(api: &Offline) -> usize {
    api.mock
        .requests()
        .iter()
        .filter(|request| request.method == "GET" && request.path.starts_with(PATH))
        .count()
}

fn held_read_fixture() -> (
    Offline,
    Arc<AtomicBool>,
    mpsc::Receiver<()>,
    mpsc::Sender<()>,
) {
    let held = Arc::new(AtomicBool::new(false));
    let armed = held.clone();
    let (ready, started) = mpsc::channel();
    let (release, wait) = mpsc::channel();
    let wait = Mutex::new(wait);
    let (api, _) = fixture_with(EvidenceFixture::default(), move |request| {
        if request.method == "GET"
            && request.path.starts_with(PATH)
            && armed.swap(false, Ordering::AcqRel)
        {
            ready.send(()).unwrap();
            wait.lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
        }
    });
    (api, held, started, release)
}

fn upload_count(api: &Offline) -> usize {
    api.mock
        .requests()
        .iter()
        .filter(|request| {
            request.method == "POST"
                && request.path.starts_with(PATH)
                && request.path.ends_with("/images")
        })
        .count()
}
