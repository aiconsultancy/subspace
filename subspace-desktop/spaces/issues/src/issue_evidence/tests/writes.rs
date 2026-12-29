mod failures;
mod fixture;
mod removals;
mod uploads;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_framework::dashboard::Dashboard as _;

use super::{entry, open, wait_for_evidence};
use crate::{
    Issues,
    issue_evidence::dialog::Submission,
    tests::{
        has, label,
        offline::{Offline, settle_board},
        render,
    },
};
use fixture::{EvidenceFixture, PATH, PNG, fixture};

const ADD: &str = "issue-evidence-add";
const EDIT: &str = "issue-evidence-edit:entry-a";
const SUBMIT: &str = "issue-evidence-submit";
fn click(cx: &mut VisualTestContext, id: &str) {
    cx.run_until_parked();
    cx.update(|window, cx| crate::tests::click_id(window, id.to_owned(), cx));
    cx.run_until_parked();
}

fn fields(board: &Entity<Issues>, cx: &mut VisualTestContext, title: &str, notes: &str) {
    cx.update(|window, cx| {
        let board = board.read(cx);
        let dialog = board.issue_evidence.writes.dialog.as_ref().unwrap();
        let draft = dialog.form.draft().unwrap();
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

fn open_with_row(
    cx: &mut TestAppContext,
    row: serde_json::Value,
) -> (Offline, Entity<Issues>, &mut VisualTestContext) {
    let (api, _, board, cx) = open_with_fixture(
        cx,
        EvidenceFixture {
            row: Some(row),
            ..Default::default()
        },
    );
    (api, board, cx)
}

fn open_with_fixture(
    cx: &mut TestAppContext,
    state: EvidenceFixture,
) -> (
    Offline,
    std::sync::Arc<std::sync::Mutex<EvidenceFixture>>,
    Entity<Issues>,
    &mut VisualTestContext,
) {
    let (api, remote) = fixture(state);
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    (api, remote, board, cx)
}

#[gpui_kit::test]
fn the_evidence_dialog_keeps_tab_focus_and_escape_restores_the_opener(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture::default());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    assert!(cx.update(|_, cx| board.read(cx).palette_commands().is_empty()));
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
fn evidence_actions_open_over_the_inline_summary_editor(cx: &mut TestAppContext) {
    let (_api, board, cx) = open_with_row(cx, entry("entry-a", "Saved title", &[], 0));
    crate::tests::click_detail_control(&board, cx, "issue-summary-edit");
    assert!(has(cx, "issue-edit-summary"));
    for action in [ADD, EDIT, "issue-evidence-remove:entry-a"] {
        crate::tests::click_detail_control(&board, cx, action);
        assert!(has(cx, "issue-evidence-dialog"), "{action}");
        crate::tests::press(cx, "escape");
        assert!(!has(cx, "issue-evidence-dialog"));
        assert!(has(cx, "issue-edit-summary"));
    }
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
fn a_stale_edit_rebases_untouched_fields_and_keeps_user_changes(cx: &mut TestAppContext) {
    let mut row = entry("entry-a", "Saved title", &[], 0);
    row["pullRequestUrl"] = json!("https://example.com/fixture/pull/42");
    row["commitSha"] = json!("a1b2c3d");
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
    render(cx);
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(matches!(dialog.phase, Submission::Ready));
        assert!(dialog.notice.as_ref().unwrap().contains("changed"));
        let draft = dialog.form.draft().unwrap();
        assert_eq!(draft.title.read(cx).value().as_ref(), "My changed title");
        assert_eq!(draft.note.read(cx).value().as_ref(), "Keep this note.");
        assert_eq!(draft.commit.read(cx).value().as_ref(), "9a8b7c6");
        assert_eq!(draft.pull_request.read(cx).value().as_ref(), "");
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
    let requests = api.mock.requests();
    let patch = requests
        .iter()
        .rfind(|request| request.method == "PATCH")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&patch.body).unwrap(),
        json!({
            "version": 2, "title": "My changed title", "note": "Keep this note."
        })
    );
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
fn editing_validates_only_the_changed_fields(cx: &mut TestAppContext) {
    let mut row = entry("entry-a", "Saved title", &[], 0);
    row["pullRequestUrl"] = json!("http://example.test/legacy\t");
    row["commitSha"] = json!("legacy-sha");
    let (api, board, cx) = open_with_row(cx, row);
    crate::tests::click_detail_control(&board, cx, EDIT);
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        let draft = dialog.form.draft().unwrap();
        assert_eq!(
            draft.pull_request.read(cx).value().as_ref(),
            "http://example.test/legacy"
        );
    });
    fields(&board, cx, "Updated title", "**Cold-cache** replay passed.");
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    let requests = api.mock.requests();
    let patch = requests
        .iter()
        .find(|request| request.method == "PATCH")
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&patch.body).unwrap(),
        json!({"version":1, "title":"Updated title"})
    );
}
