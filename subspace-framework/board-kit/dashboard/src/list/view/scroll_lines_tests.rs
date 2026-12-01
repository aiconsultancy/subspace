//! The retained failure banner: its progress note and recovery controls stay
//! readable and reachable in a narrow pane.

use std::cell::Cell;
use std::rc::Rc;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    AnyElement, App, Context, Entity, EventEmitter, FocusHandle, Focusable,
    InteractiveElement as _, IntoElement, ParentElement as _, Render, Role, TestAppContext,
    TestSupportExt as _, VisualTestContext, Window, div, px, size,
};

use crate::action::Intent;
use crate::feedback;
use crate::list::{self, Detail, Glyph, Group, ListDashboard, ListState, LoadStatus, Row};
use crate::tokens::Tone;
use crate::{Dashboard, DashboardEvent};
use subspace_lucide::IconName;

const TITLE: &str = "Could not sign in";
const MESSAGE: &str = "The example CLI sign-in expired.";
const NOTE_ID: &str = "retained-failure-note";
const SIGN_IN_ID: &str = "retained-failure-sign-in";
const COPY_ID: &str = "retained-failure-copy";
const GROUP_KEY: &str = "example/repo";

/// A list that failed while keeping its rows, with two recovery actions of
/// its own before Retry.
struct RetainedFailure {
    focus: FocusHandle,
    list: ListState,
    sign_ins: Rc<Cell<usize>>,
    retries: Rc<Cell<usize>>,
}

impl RetainedFailure {
    fn row() -> Row {
        Row {
            key: "row-1".into(),
            icon: Glyph::new("●", Tone::Green),
            id: Some("#12".into()),
            title: "A retained fixture row".into(),
            trailing: Vec::new(),
            done: false,
            indent: 0,
        }
    }

    fn group() -> Group {
        Group {
            key: GROUP_KEY.into(),
            icon: Glyph::new("▣", Tone::Muted),
            name: "example/repo".into(),
            count: Some("1".into()),
            rows: vec![Self::row()],
        }
    }
}

impl EventEmitter<DashboardEvent> for RetainedFailure {}

impl Focusable for RetainedFailure {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl Render for RetainedFailure {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        list::render(self, window, cx)
    }
}

impl Dashboard for RetainedFailure {
    const ID: &'static str = "list-retained-failure-tests";
    const TITLE: &'static str = "Retained failure";

    fn new(_: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut list = ListState::new(vec![Self::group()]);
        list.set_status(LoadStatus::Failed {
            title: TITLE.into(),
            message: MESSAGE.into(),
        });
        Self {
            focus: cx.focus_handle(),
            list,
            sign_ins: Rc::new(Cell::new(0)),
            retries: Rc::new(Cell::new(0)),
        }
    }

    fn reload(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.retries.set(self.retries.get() + 1);
        cx.notify();
    }
}

impl ListDashboard for RetainedFailure {
    fn list(&self) -> &ListState {
        &self.list
    }

    fn list_mut(&mut self) -> &mut ListState {
        &mut self.list
    }

    fn detail(&self, _: &str) -> Option<Detail> {
        None
    }

    fn failed_actions(&self, _: &mut Context<Self>) -> Vec<AnyElement> {
        let sign_ins = self.sign_ins.clone();
        vec![
            feedback::recovery_action(
                SIGN_IN_ID,
                Intent::Primary,
                IconName::LogIn,
                "Sign in with CLI",
                move |_, _, _| sign_ins.set(sign_ins.get() + 1),
            )
            .into_any_element(),
            feedback::recovery_action(
                COPY_ID,
                Intent::Neutral,
                IconName::Copy,
                "Copy sign-in command",
                |_, _, _| {},
            )
            .into_any_element(),
        ]
    }

    fn failed_note(&self, tokens: &crate::Tokens, _: &mut Context<Self>) -> Option<AnyElement> {
        Some(
            div()
                .id(NOTE_ID)
                .test_support()
                .child(feedback::loading_line(
                    tokens,
                    "retained-failure-note-text",
                    "Waiting for the CLI sign-in to finish…",
                ))
                .into_any_element(),
        )
    }
}

#[gpui_kit::test]
fn retained_failure_note_and_actions_stay_reachable_in_a_narrow_pane(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let (board, cx) = cx.add_window_view(RetainedFailure::new);
    cx.simulate_resize(size(px(320.), px(600.)));
    let retry = feedback::text_key("list-banner", "banner", "retry", TITLE);
    cx.update(|window, cx| {
        window.render_frame(cx);
        window.render_frame(cx);
        let viewport = window.viewport_size();
        let note = window.find(NOTE_ID).bounds();
        assert!(
            note.size.height > px(0.) && note.top() >= px(0.) && note.bottom() <= viewport.height,
            "the note is visible: {note:?} outside {viewport:?}"
        );
        for id in [SIGN_IN_ID.to_string(), COPY_ID.to_string(), retry.clone()] {
            let control = window.find(id.clone());
            assert_eq!(control.role(), Some(Role::Button), "{id}");
            let bounds = control.bounds();
            assert!(
                bounds.left() >= px(0.) && bounds.right() <= viewport.width,
                "{id} is cut off: {bounds:?} outside {viewport:?}"
            );
            assert!(
                bounds.top() >= px(0.) && bounds.bottom() <= viewport.height,
                "{id} is below the pane: {bounds:?} outside {viewport:?}"
            );
        }
        window.click(SIGN_IN_ID, cx);
        window.click(retry, cx);
    });
    assert_eq!(board.read_with(cx, |board, _| board.sign_ins.get()), 1);
    assert_eq!(board.read_with(cx, |board, _| board.retries.get()), 1);
}

#[gpui_kit::test]
fn enter_activates_the_focused_recovery_button_or_the_list_selection(cx: &mut TestAppContext) {
    let (board, cx) = mount_with_keys(cx);
    cx.update(|window, cx| {
        let focus = board.read(cx).focus.clone();
        focus.focus(window, cx);
        window.press("down", cx);
        window.press("enter", cx);
        assert!(board.read(cx).list.is_folded(GROUP_KEY));
        window.press("enter", cx);
        assert!(!board.read(cx).list.is_folded(GROUP_KEY));
        window.press("end", cx);

        window.press("tab", cx);
        assert_eq!(window.find(SIGN_IN_ID).focused(), Some(true));
        window.press("enter", cx);
        assert_eq!(board.read(cx).sign_ins.get(), 1);
        assert!(board.read(cx).list.open_row().is_none());
        window.press("space", cx);
        assert_eq!(board.read(cx).sign_ins.get(), 2);

        window.press("tab", cx);
        assert_eq!(window.find(COPY_ID).focused(), Some(true));
        window.press("tab", cx);
        let retry = feedback::text_key("list-banner", "banner", "retry", TITLE);
        assert_eq!(window.find(retry).focused(), Some(true));
        window.press("enter", cx);
        assert_eq!(board.read(cx).retries.get(), 1);
        assert!(board.read(cx).list.open_row().is_none());

        focus.focus(window, cx);
        window.press("enter", cx);
        assert_eq!(
            board.read(cx).list.open_row().map(|row| row.key.as_str()),
            Some("row-1")
        );
    });
}

#[gpui_kit::test]
fn tab_reveals_a_recovery_button_above_the_scrolled_list(cx: &mut TestAppContext) {
    let (board, cx) = mount_with_keys(cx);
    cx.simulate_resize(size(px(320.), px(120.)));
    cx.update(|window, cx| {
        let mut group = RetainedFailure::group();
        group.rows.extend((2..=12).map(|index| Row {
            key: format!("row-{index}").into(),
            ..RetainedFailure::row()
        }));
        board.update(cx, |board, cx| {
            board.list.set_groups(vec![group]);
            cx.notify();
        });
        board.read(cx).focus.clone().focus(window, cx);
        window.press("end", cx);
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find(SIGN_IN_ID).bounds().bottom() <= px(0.));
        window.press("tab", cx);
    });
    cx.update(assert_sign_in_visible);
}

#[gpui_kit::test]
fn tab_reveals_a_recovery_button_below_the_failed_state_message(cx: &mut TestAppContext) {
    let (board, cx) = mount_with_keys(cx);
    cx.simulate_resize(size(px(320.), px(120.)));
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.list.set_groups(Vec::new());
            cx.notify();
        });
        board.read(cx).focus.clone().focus(window, cx);
        window.render_frame(cx);
        assert!(window.find(SIGN_IN_ID).bounds().top() >= window.viewport_size().height);
        window.press("tab", cx);
    });
    cx.update(|window, cx| {
        assert_sign_in_visible(window, cx);
        window.press("enter", cx);
        assert_eq!(board.read(cx).sign_ins.get(), 1);
    });
}

fn assert_sign_in_visible(window: &mut Window, cx: &mut App) {
    window.render_frame(cx);
    let button = window.find(SIGN_IN_ID);
    assert_eq!(button.focused(), Some(true));
    assert!(button.bounds().top() >= px(0.));
    assert!(button.bounds().bottom() <= window.viewport_size().height);
}

fn mount_with_keys(cx: &mut TestAppContext) -> (Entity<RetainedFailure>, &mut VisualTestContext) {
    cx.update(gpui_kit::init);
    cx.update(crate::bind_keys);
    let (board, cx) = cx.add_window_view(RetainedFailure::new);
    cx.update(|window, cx| {
        window.replace_root(cx, |window, cx| {
            gpui_kit::base::Root::new(board.clone(), window, cx)
        });
    });
    (board, cx)
}
