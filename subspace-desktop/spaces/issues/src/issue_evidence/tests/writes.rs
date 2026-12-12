mod fixture;
mod uploads;

use gpui_kit::{Entity, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use serde_json::json;
use subspace_framework::dashboard::Dashboard as _;

use super::{PATH, entry, open, wait_for_evidence};
use crate::{
    Issues,
    issue_evidence::dialog::{IssueEvidenceForm, Submission},
    tests::{has, label, offline::settle_board, render},
};
use fixture::{EvidenceFixture, PNG, fixture};

const ADD: &str = "issue-evidence-add";
const EDIT: &str = "issue-evidence-edit:entry-a";
const SUBMIT: &str = "issue-evidence-submit";
fn click(cx: &mut VisualTestContext, id: &str) {
    render(cx);
    cx.update(|window, cx| window.click(id.to_owned(), cx));
    render(cx);
}

fn fields(board: &Entity<Issues>, cx: &mut VisualTestContext, title: &str, notes: &str) {
    cx.update(|window, cx| {
        let board = board.read(cx);
        let dialog = board.issue_evidence.writes.dialog.as_ref().unwrap();
        let IssueEvidenceForm::Edit(draft) = &dialog.form else {
            panic!("expected editor")
        };
        let (heading, note) = (draft.title.clone(), draft.note.clone());
        heading.update(cx, |field, cx| field.set_value(title, window, cx));
        note.update(cx, |field, cx| field.set_value(notes, window, cx));
    });
}

fn has_count(board: &Entity<Issues>, cx: &mut VisualTestContext, count: usize) {
    settle_board(board, cx, |b| {
        b.issue_evidence_count() == Some(count) && !b.issue_evidence_dialog_open()
    });
    render(cx);
}

#[gpui_kit::test]
fn the_evidence_dialog_keeps_tab_focus_and_escape_restores_the_opener(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture::default());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    for _ in 0..10 {
        crate::tests::press(cx, "tab");
        assert!(cx.update(|window, cx| {
            board
                .read(cx)
                .issue_evidence
                .writes
                .dialog
                .as_ref()
                .unwrap()
                .focus
                .contains_focused(window, cx)
        }));
    }
    crate::tests::press(cx, "escape");
    assert!(!has(cx, "issue-evidence-dialog"));
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence
            .writes
            .add_focus
            .is_focused(window)
    }));
}

#[gpui_kit::test]
fn adds_note_only_evidence_and_keeps_it_through_a_failed_refresh(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture::default());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    assert!(cx.update(|_, cx| board.read(cx).modal(cx).is_some()));
    fields(&board, cx, "Keyboard playback", "");
    click(cx, SUBMIT);
    assert!(
        api.mock
            .requests()
            .iter()
            .all(|request| request.method != "POST")
    );
    fields(&board, cx, "Keyboard playback", "Passed.");
    state.lock().unwrap().read_failed = true;
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    wait_for_evidence(&board, cx);
    assert_eq!(
        label(cx, "issue-evidence-entry:entry-a").as_deref(),
        Some("Keyboard playback")
    );
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence
            .writes
            .add_focus
            .is_focused(window)
    }));
    assert!(
        api.mock
            .requests()
            .iter()
            .all(|request| request.method != "POST" || request.path == PATH)
    );
}

#[gpui_kit::test]
fn a_stale_edit_keeps_the_draft_until_the_newer_version_loads(cx: &mut TestAppContext) {
    let row = entry("entry-a", "Saved title", &[], 0);
    let (api, state) = fixture(EvidenceFixture {
        row: Some(row),
        conflict: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, EDIT);
    fields(&board, cx, "My changed title", "Keep this note.");
    click(cx, SUBMIT);
    settle_board(&board, cx, |b| {
        b.issue_evidence_entry("entry-a")
            .is_some_and(|row| row.data.version == 2)
    });
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(dialog.phase == Submission::Ready);
        assert!(dialog.notice.as_ref().unwrap().contains("changed"));
        let IssueEvidenceForm::Edit(draft) = &dialog.form else {
            panic!("expected editor")
        };
        assert_eq!(draft.title.read(cx).value().as_ref(), "My changed title");
        assert_eq!(draft.note.read(cx).value().as_ref(), "Keep this note.");
    });
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    assert_eq!(
        label(cx, "issue-evidence-entry:entry-a").as_deref(),
        Some("My changed title")
    );
    assert_eq!(
        state.lock().unwrap().row.as_ref().unwrap()["commitSha"],
        "9a8b7c6"
    );
}

#[gpui_kit::test]
fn removing_a_screenshot_and_entry_confirms_and_moves_focus(cx: &mut TestAppContext) {
    let row = entry(
        "entry-a",
        "Playback",
        &["screenshot-1", "screenshot-2"],
        PNG.len(),
    );
    let (api, _) = fixture(EvidenceFixture {
        row: Some(row),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove-image:screenshot-1");
    assert!(has(cx, "issue-evidence-dialog"));
    click(cx, SUBMIT);
    settle_board(&board, cx, |b| {
        b.issue_evidence_images("entry-a")
            .is_some_and(|images| images.len() == 1)
    });
    render(cx);
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence_entry("entry-a")
            .unwrap()
            .image_actions["screenshot-2"]
            .is_focused(window)
    }));
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove:entry-a");
    assert!(has(cx, "issue-evidence-dialog"));
    click(cx, SUBMIT);
    has_count(&board, cx, 0);
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence
            .writes
            .add_focus
            .is_focused(window)
    }));
}

#[gpui_kit::test]
fn read_only_shows_entries_without_actions_and_hides_empty_evidence(cx: &mut TestAppContext) {
    let mut row = entry("entry-a", "Read only", &["screenshot-1"], PNG.len());
    row["canEdit"] = json!(false);
    let (api, _) = fixture(EvidenceFixture {
        row: Some(row),
        viewer: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    assert!(has(cx, "issue-evidence-entry:entry-a"));
    for id in [
        ADD,
        EDIT,
        "issue-evidence-remove:entry-a",
        "issue-evidence-remove-image:screenshot-1",
    ] {
        assert!(!has(cx, id), "{id}");
    }
    assert!(cx.update(|_, cx| board.read(cx).issue_evidence_commands().is_empty()));
    board.update(cx, |board, cx| board.open_detail("SUB-2".into(), cx));
    has_count(&board, cx, 0);
    assert!(!has(cx, "issue-evidence"));
}

#[gpui_kit::test]
fn an_unsupported_write_route_hides_actions_and_keeps_reading(cx: &mut TestAppContext) {
    let row = entry("entry-a", "Readable", &[], 0);
    let (api, _) = fixture(EvidenceFixture {
        row: Some(row),
        write_refused: Some(501),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Refused", "Fixture note");
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    assert!(has(cx, "issue-evidence-entry:entry-a"));
    assert!(!has(cx, ADD));
    assert!(!has(cx, EDIT));
}
