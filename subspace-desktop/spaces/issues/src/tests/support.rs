//! Frame, input and assertion helpers shared by the board's interaction tests.

use gpui_kit::test::{TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{App, ElementId, Entity, VisualTestContext, Window, px};
use subspace_framework::dashboard::workspace::{SpaceDock, SpaceDocks};
use subspace_framework::dashboard::{Dashboard as _, ListDashboard as _};

use crate::Issues;
use crate::model::{ProjectScope, SubIssues, Tab};
use crate::requests::{ListChoice, Request};
use crate::view::lanes::lead_id;

pub(crate) fn render(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
}

/// Delivers frames as the display would: the window's next-frame callbacks,
/// then a draw, so work waiting for frames runs.
pub(crate) fn settle_frames(cx: &mut VisualTestContext) {
    for _ in 0..4 {
        cx.update(|window, cx| {
            window.simulate_next_frame(cx);
        });
        render(cx);
    }
}

pub(crate) fn click_detail_control(board: &Entity<Issues>, cx: &mut VisualTestContext, id: &str) {
    render(cx);
    cx.update(|window, cx| {
        let scroll = &board.read(cx).issue_view.scroll;
        let y = scroll.offset().y + scroll.bounds().center().y
            - window.find(id.to_owned()).bounds().center().y;
        scroll.set_offset(gpui_kit::point(
            px(0.),
            y.clamp(-scroll.max_offset().y, px(0.)),
        ));
    });
    render(cx);
    cx.update(|window, cx| click_id_current(window, id.to_owned(), cx));
    cx.run_until_parked();
}

/// Uses a dock's switch as the shell's status bar does: through the Space's
/// dock contract.
pub(crate) fn use_dock_switch(board: &Entity<Issues>, cx: &mut VisualTestContext, dock: SpaceDock) {
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            subspace_framework::dashboard::Dashboard::toggle_dock(board, dock, window, cx)
        })
    });
    render(cx);
}

/// What the Space reports for the status bar's dock switches.
pub(crate) fn docks(board: &Entity<Issues>, cx: &mut VisualTestContext) -> SpaceDocks {
    cx.update(|_, cx| board.read(cx).docks(cx))
}

pub(crate) fn has(cx: &mut VisualTestContext, id: &'static str) -> bool {
    cx.update(|window, _| window.try_find(id).is_some())
}

/// The accessible name of the element `id`.
pub(crate) fn label(cx: &mut VisualTestContext, id: &'static str) -> Option<String> {
    cx.update(|window, _| {
        window
            .try_find(id)
            .and_then(|found| found.label().map(str::to_owned))
    })
}

/// Whether an element is named `text` for assistive technology.
pub(crate) fn labelled(cx: &mut VisualTestContext, text: &str) -> bool {
    cx.update(|window, _| window.try_find_by_label(text).is_some())
}

/// Whether the row with list key `key` is drawn.
pub(crate) fn row_shown(cx: &mut VisualTestContext, key: &str) -> bool {
    cx.update(|window, _| window.try_find(lead_id(key)).is_some())
}

pub(crate) fn press(cx: &mut VisualTestContext, key: &str) {
    cx.update(|window, cx| press_key(window, key, cx));
    cx.run_until_parked();
}

/// Dispatches a key's down and up events like `TestWindowExt::press`, then
/// draws one frame instead of the frame before and after the key.
pub(crate) fn press_key(window: &mut Window, key: &str, cx: &mut App) {
    use gpui_kit::InputEvent as _;
    let keystroke = gpui_kit::Keystroke::parse_with_os(key, cx.platform_info().os)
        .unwrap_or_else(|error| panic!("invalid test keystroke: {error}"));
    let keystroke = if matches!(keystroke.key.as_str(), "enter" | "tab") {
        window.dispatch_event(
            gpui_kit::KeyDownEvent {
                keystroke: keystroke.clone(),
                is_held: false,
                prefer_character_input: false,
            }
            .to_platform_input(),
            cx,
        );
        keystroke
    } else {
        let key = keystroke.with_simulated_ime();
        window.dispatch_keystroke(key.clone(), cx);
        key
    };
    window.dispatch_event(gpui_kit::KeyUpEvent { keystroke }.to_platform_input(), cx);
    window.render_frame(cx);
}

/// Commits `text` in one text-input event and draws one frame. Use this for
/// long values where `Window::input`'s per-character frames add no behaviour.
pub(crate) fn commit_text(window: &mut Window, text: &str, cx: &mut App) {
    window.dispatch_keystroke(
        gpui_kit::Keystroke {
            modifiers: gpui_kit::Modifiers::default(),
            key: text.to_owned(),
            key_char: Some(text.to_owned()),
        },
        cx,
    );
    window.render_frame(cx);
}

/// Clicks the centre of `id` with real pointer events, drawing the frame
/// before (target bounds) and after instead of after every pointer step.
pub(crate) fn click_id(window: &mut Window, id: impl Into<ElementId>, cx: &mut App) {
    window.render_frame(cx);
    click_id_current(window, id, cx);
}

/// Clicks `id` whose target is in the last drawn frame, then draws the result.
pub(crate) fn click_id_current(window: &mut Window, id: impl Into<ElementId>, cx: &mut App) {
    use gpui_kit::InputEvent as _;
    let id = id.into();
    let target = window.find(id);
    let position = target.bounds().center();
    let modifiers = window.modifiers();
    window.dispatch_event(
        gpui_kit::MouseMoveEvent {
            position,
            pressed_button: None,
            modifiers,
        }
        .to_platform_input(),
        cx,
    );
    window.dispatch_event(
        gpui_kit::MouseDownEvent {
            button: gpui_kit::MouseButton::Left,
            position,
            modifiers,
            click_count: 1,
            first_mouse: false,
        }
        .to_platform_input(),
        cx,
    );
    window.dispatch_event(
        gpui_kit::MouseUpEvent {
            button: gpui_kit::MouseButton::Left,
            position,
            modifiers,
            click_count: 1,
        }
        .to_platform_input(),
        cx,
    );
    window.render_frame(cx);
}

/// The requests the board made since the last call.
pub(crate) fn requests(board: &Entity<Issues>, cx: &mut VisualTestContext) -> Vec<Request> {
    board.update(cx, |board, _| board.take_requests())
}

pub(crate) fn selected(board: &Entity<Issues>, cx: &mut VisualTestContext) -> Option<String> {
    cx.update(|_, cx| board.read(cx).list().selected().map(ToString::to_string))
}

/// A list read for NET with these choices.
pub(crate) fn choice(tab: Tab, search: &str, sub_issues: SubIssues) -> Request {
    Request::List(ListChoice {
        tab,
        project: ProjectScope::Project("SUB".into()),
        search: search.into(),
        sub_issues,
        filters: Default::default(),
        initiative: None,
    })
}

/// The accessible name of the row with list key `key`.
pub(crate) fn row_name(
    board: &Entity<Issues>,
    key: &str,
    cx: &mut VisualTestContext,
) -> Option<String> {
    cx.update(|_, cx| {
        let board = board.read(cx);
        let row = board.list().rows().find(|row| row.key.as_ref() == key)?;
        Some(board.row_accessible_label(row, cx).to_string())
    })
}
