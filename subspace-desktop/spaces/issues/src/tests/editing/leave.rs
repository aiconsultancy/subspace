use std::{cell::Cell, rc::Rc};

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_framework::dashboard::Dashboard as _;

use super::{
    board_with_hub, has, issue_edit_route, offline_with, patch_bodies, render, settle_board,
};
use crate::Issues;

fn edit_due_date(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    super::open_page(board, cx);
    cx.update(|w, cx| {
        crate::tests::click_id(w, "issue-property-edit:Due date", cx);
        crate::tests::commit_text(w, "2026-12-04", cx);
    });
    render(cx);
    assert!(board.read_with(cx, |b, cx| b.issue_editor_dirty(cx)));
}

fn try_leaving(board: &Entity<Issues>, cx: &mut VisualTestContext) -> Rc<Cell<bool>> {
    let continued = Rc::new(Cell::new(false));
    let observation = continued.clone();
    board.update_in(cx, |board, window, cx| {
        assert!(!board.prepare_to_leave(Box::new(move |_, _| observation.set(true)), window, cx,));
    });
    continued
}

#[gpui_kit::test]
fn leaving_issues_can_keep_or_discard_a_dirty_inline_edit(cx: &mut TestAppContext) {
    let fixture = offline_with(issue_edit_route);
    let (board, cx) = board_with_hub(&fixture, cx);
    edit_due_date(&board, cx);

    let kept = try_leaving(&board, cx);
    cx.simulate_prompt_answer("Keep editing");
    render(cx);
    assert!(!kept.get());
    assert!(has(cx, "issue-inline-save"));
    assert!(board.read_with(cx, |b, cx| b.issue_editor_dirty(cx)));

    let discarded = try_leaving(&board, cx);
    cx.simulate_prompt_answer("Discard and leave");
    render(cx);
    assert!(discarded.get());
    assert!(board.read_with(cx, |board, _| board.editor.is_none()));
    assert!(patch_bodies(&fixture).is_empty());
}

#[gpui_kit::test]
fn leaving_issues_waits_for_a_successful_save(cx: &mut TestAppContext) {
    let fixture = offline_with(issue_edit_route);
    let (board, cx) = board_with_hub(&fixture, cx);
    edit_due_date(&board, cx);

    let continued = try_leaving(&board, cx);
    assert!(!continued.get());
    cx.simulate_prompt_answer("Save and leave");
    settle_board(&board, cx, |b| b.editor.is_none());
    assert!(continued.get());
    assert_eq!(
        patch_bodies(&fixture),
        [json!({"version":1,"dueDate":"2026-12-04"})]
    );
}

#[gpui_kit::test]
fn a_failed_leave_save_keeps_the_issue_and_its_edit(cx: &mut TestAppContext) {
    let fixture = offline_with(|request| {
        if request.method == "PATCH" {
            return Some((409, "{}".into()));
        }
        issue_edit_route(request)
    });
    let (board, cx) = board_with_hub(&fixture, cx);
    edit_due_date(&board, cx);

    let continued = try_leaving(&board, cx);
    cx.simulate_prompt_answer("Save and leave");
    settle_board(&board, cx, |b| {
        !patch_bodies(&fixture).is_empty() && !b.issue_editor_busy()
    });
    render(cx);
    assert!(!continued.get());
    assert!(has(cx, "issue-editor-reload-version"));
    assert!(board.read_with(cx, |b, cx| b.issue_editor_dirty(cx)));
}

fn project_move_from_dirty_editor(cx: &mut TestAppContext, answer: &str) -> Vec<serde_json::Value> {
    let fixture = offline_with(issue_edit_route);
    let (board, cx) = super::open_editor(&fixture, cx);
    cx.update(|w, cx| {
        crate::tests::press_key(w, subspace_framework::dashboard::secondary!("a"), cx);
        crate::tests::commit_text(w, "Title before the move", cx);
        crate::tests::click_id(w, "issue-edit-project", cx);
    });
    cx.simulate_prompt_answer(answer);
    settle_board(&board, cx, |board| board.project_move.is_some());
    render(cx);
    assert!(has(cx, "issue-move-project"));
    patch_bodies(&fixture)
}

#[gpui_kit::test]
fn the_full_editor_opens_the_move_after_discarding_its_draft(cx: &mut TestAppContext) {
    assert!(project_move_from_dirty_editor(cx, "Discard and leave").is_empty());
}

#[gpui_kit::test]
fn the_full_editor_opens_the_move_after_saving_its_draft(cx: &mut TestAppContext) {
    assert_eq!(
        project_move_from_dirty_editor(cx, "Save and leave"),
        [json!({"version":1,"title":"Title before the move"})]
    );
}
