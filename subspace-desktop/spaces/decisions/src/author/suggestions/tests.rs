use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Focusable as _, TestAppContext};

use super::{Choice, Kind, Mode};
use crate::model::ProjectChoice;
use crate::tests::{click, has, mount, render};

#[test]
fn list_completion_replaces_only_the_comma_separated_token_at_the_caret() {
    let text = "first,  archivé, third";
    let cursor = "first,  archi".len();
    let part = Kind::Tag.fragment(text, cursor).unwrap();
    assert_eq!(part.query, "archi");
    assert_eq!(&text[part.range], "archivé");
    assert!(Kind::Issue.fragment("EX-2, ", 6).is_none());
}

#[test]
fn linked_issue_completion_preserves_neighbouring_space_separated_keys() {
    let text = "EX-11 EX-42 EX-43";
    let issue = Kind::Issue.fragment(text, "EX-11 EX-4".len()).unwrap();
    assert_eq!(issue.query, "EX-4");
    assert_eq!(&text[issue.range], "EX-42");
    let first = Kind::Issue.fragment(text, "EX-11".len()).unwrap();
    assert_eq!(&text[first.range], "EX-11");
    let title = "Handle UTF-8 filenames";
    assert_eq!(
        Kind::Issue.fragment(title, title.len()).unwrap().query,
        title
    );
    let text = "EX-11 update relay EX-43";
    let title = Kind::Issue
        .fragment(text, "EX-11 update relay ".len())
        .unwrap();
    assert_eq!(title.query, "update relay");
    assert_eq!(&text[title.range], "update relay");
}

#[gpui_kit::test]
fn tags_suggest_matches_and_let_the_keyboard_choose_or_dismiss(cx: &mut TestAppContext) {
    let (board, cx) = mount(cx);
    board.update(cx, |board, _| {
        board
            .session
            .tags
            .extend(["architecture".into(), "archive".into()]);
    });
    render(cx);
    click(cx, "decisions-new");
    click(cx, "decision-more-fields");
    let suggestions = cx.update(|window, cx| {
        let Mode::Draft { draft, .. } = &board.read(cx).author.as_ref().unwrap().mode else {
            panic!("expected a draft");
        };
        let suggestions = draft.tag_suggestions.clone();
        draft.tags.read(cx).focus_handle(cx).focus(window, cx);
        window.render_frame(cx);
        window.input("arch", cx);
        suggestions
    });
    cx.update(|window, cx| {
        assert_eq!(suggestions.read(cx).results.len(), 2);
        window.press("escape", cx);
        assert!(suggestions.read(cx).results.is_empty());
        window.input("i", cx);
    });
    cx.update(|window, cx| {
        window.press("down", cx);
        window.press("enter", cx);
        assert_eq!(suggestions.read(cx).value(None, cx), "archive, ");
    });
    assert!(has(cx, "decision-author-dialog"));
    cx.update(|window, cx| window.input("arch", cx));
    cx.update(|window, cx| {
        assert_eq!(suggestions.read(cx).results.len(), 1);
        suggestions.read(cx).field.clone().update(cx, |field, cx| {
            field.set_selected_range(0..0, cx);
        });
        window.render_frame(cx);
    });
    cx.update(|_, cx| assert!(suggestions.read(cx).results.is_empty()));
    cx.update(|window, cx| window.input("arch", cx));
    cx.update(|window, cx| {
        let Mode::Draft { draft, .. } = &board.read(cx).author.as_ref().unwrap().mode else {
            panic!("expected a draft");
        };
        draft.title.read(cx).focus_handle(cx).focus(window, cx);
        window.render_frame(cx);
    });
    cx.update(|_, cx| assert!(suggestions.read(cx).results.is_empty()));
}

#[gpui_kit::test]
fn a_predecessor_selection_resolves_only_in_its_project(cx: &mut TestAppContext) {
    let (board, cx) = mount(cx);
    board.update(cx, |board, _| {
        board.choice.project = ProjectChoice::Project("WARP".into())
    });
    render(cx);
    click(cx, "decisions-new");
    let (predecessor, picker) = cx.update(|_, cx| {
        let Mode::Draft { draft, .. } = &board.read(cx).author.as_ref().unwrap().mode else {
            panic!("expected a draft");
        };
        (
            draft.predecessor_suggestions.clone(),
            draft.project.as_ref().unwrap().select.clone(),
        )
    });
    cx.update(|window, cx| {
        predecessor.update(cx, |suggestions, cx| {
            suggestions
                .field
                .update(cx, |field, cx| field.set_value("relay", window, cx));
            let choice = Choice::new(
                "D-00002-WARP".into(),
                "Review the relay".into(),
                "decision-2".into(),
            );
            suggestions.show("relay".into(), vec![choice], cx);
            suggestions.accept(0, window, cx);
            assert_eq!(suggestions.value(Some("project-WARP"), cx), "decision-2");
            assert!(suggestions.value(Some("project-NAV"), cx).is_empty());
        });
    });
    cx.update(|window, cx| {
        picker.update(cx, |picker, cx| {
            let project = "project-NAV".to_owned();
            picker.set_selected_value(&project, window, cx);
            cx.emit(SelectEvent::Confirm(Some(project)));
        });
    });
    cx.update(|_, cx| assert!(predecessor.read(cx).field.read(cx).value().is_empty()));
}

#[gpui_kit::test]
fn a_pending_issue_lookup_stays_in_its_token_and_consumes_escape(cx: &mut TestAppContext) {
    let (board, cx) = mount(cx);
    board.update(cx, |board, _| {
        board.choice.project = ProjectChoice::Project("WARP".into())
    });
    render(cx);
    click(cx, "decisions-new");
    let (suggestions, field) = cx.update(|window, cx| {
        let Mode::Draft { draft, .. } = &board.read(cx).author.as_ref().unwrap().mode else {
            panic!("expected a draft");
        };
        let field = draft.issues.clone();
        let suggestions = draft.issue_suggestions.clone();
        field.read(cx).focus_handle(cx).focus(window, cx);
        (suggestions, field)
    });
    let text = "WARP-4, WARP-42";
    cx.update(|window, cx| {
        field.update(cx, |field, cx| {
            field.set_value(text, window, cx);
            let first = "WARP-4".len();
            field.set_selected_range(first..first, cx);
        });
        suggestions.update(cx, |suggestions, cx| suggestions.search(window, cx));
    });
    cx.update(|_, cx| {
        assert!(suggestions.read(cx).task.is_some());
        let second = "WARP-4, WARP-4".len();
        field.update(cx, |field, cx| field.set_selected_range(second..second, cx));
    });
    cx.update(|window, cx| {
        assert!(suggestions.read(cx).task.is_none());
        suggestions.update(cx, |suggestions, cx| suggestions.search(window, cx));
    });
    cx.update(|window, cx| {
        assert!(suggestions.read(cx).task.is_some());
        window.press("escape", cx);
        assert!(suggestions.read(cx).task.is_none());
    });
    assert!(has(cx, "decision-author-dialog"));
}
use gpui_kit::component::select::SelectEvent;
