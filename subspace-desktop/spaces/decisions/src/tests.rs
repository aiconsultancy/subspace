//! Render, click and keyboard tests of the Space in a window, reading the
//! fictional fixture decisions. The pure modules keep their own tests.

mod account;
mod comments;
mod issues;
mod list;
mod page;
mod wrapping;

use std::cell::RefCell;
use std::rc::Rc;

use gpui_kit::test::{TestQueryExt as _, TestWindowExt as _};
use gpui_kit::{
    App, AppContext as _, ElementId, Entity, KeyDownEvent, KeyUpEvent, Keystroke, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, PlatformInput, Subscription, TestAppContext,
    VisualTestContext, Window, px, size,
};
use subspace_framework::dashboard::{
    BoardNavigation, Dashboard as _, DashboardEvent, ListDashboard as _, list as shared_list,
};

use crate::load::Reader;
use crate::{Decisions, fixtures, lanes, listing};

/// The mock-up's size.
const WIDTH: f32 = 1440.;
const HEIGHT: f32 = 900.;

/// The Space in a 1440 × 900 window, shown, with its first read landed.
pub(crate) fn mount(cx: &mut TestAppContext) -> (Entity<Decisions>, &mut VisualTestContext) {
    mount_with(fixtures::reader(), cx)
}

/// The Space reading with `reader`, on the All view as if the person had
/// chosen it before, so every fixture decision shows.
pub(crate) fn mount_with(
    reader: Reader,
    cx: &mut TestAppContext,
) -> (Entity<Decisions>, &mut VisualTestContext) {
    mount_saved(reader, Some("all"), cx)
}

/// The Space reading with `reader`, with `view` saved as the list's view,
/// or no view saved.
pub(crate) fn mount_saved<'a>(
    reader: Reader,
    view: Option<&str>,
    cx: &'a mut TestAppContext,
) -> (Entity<Decisions>, &'a mut VisualTestContext) {
    let (board, cx) = mount_saved_without_frame(reader, view, cx);
    redraw(cx);
    (board, cx)
}

/// [`mount_saved`] with its reads settled but its first frame not yet drawn.
/// Draw before any window query, click, or keystroke that needs a snapshot.
fn mount_saved_without_frame<'a>(
    reader: Reader,
    view: Option<&str>,
    cx: &'a mut TestAppContext,
) -> (Entity<Decisions>, &'a mut VisualTestContext) {
    bind(cx);
    if let Some(view) = view {
        cx.update(|cx| subspace_framework::dashboard::prefs::set(cx, "decisions.view", view));
    }
    let built = std::rc::Rc::new(std::cell::RefCell::new(None));
    let captured = built.clone();
    let window = cx.open_window(size(px(WIDTH), px(HEIGHT)), move |window, root_cx| {
        let board = root_cx.new(|cx| Decisions::new(window, cx));
        *captured.borrow_mut() = Some(board.clone());
        gpui_kit::base::Root::new(board, window, root_cx)
    });
    let board = built.borrow_mut().take().unwrap();
    let cx = VisualTestContext::from_window(window.into(), cx).into_mut();
    board.update(cx, move |board, _| {
        board.reader = reader;
        board.comment_service = comments::quiet();
    });
    cx.update(|window, cx| {
        window.activate_window();
        board.update(cx, |board, cx| {
            board.focus.focus(window, cx);
            board.activate(window, cx);
        });
    });
    cx.run_until_parked();
    (board, cx)
}

/// [`mount`] with its reads settled but its first frame not yet drawn.
pub(crate) fn mount_no_frame(
    cx: &mut TestAppContext,
) -> (Entity<Decisions>, &mut VisualTestContext) {
    mount_with_no_frame(fixtures::reader(), cx)
}

/// [`mount_with`] with its reads settled but its first frame not yet drawn.
pub(crate) fn mount_with_no_frame(
    reader: Reader,
    cx: &mut TestAppContext,
) -> (Entity<Decisions>, &mut VisualTestContext) {
    mount_saved_without_frame(reader, Some("all"), cx)
}

/// GPUI Kit, the preferences, and the shared keys and the Space's.
fn bind(cx: &mut TestAppContext) {
    cx.update(|cx| {
        gpui_kit::init(cx);
        subspace_framework::dashboard::prefs::init_file(None, cx);
        subspace_framework::dashboard::bind_keys(cx);
        Decisions::bind_keys(cx);
    });
}

/// Lets pending reads and tasks run. GPUI's test mode draws dirty windows
/// while it flushes their effects, so a notified window is already current.
pub(crate) fn render(cx: &mut VisualTestContext) {
    cx.run_until_parked();
}

/// Lets pending tasks run and forces one frame, for state changed without a
/// notification.
pub(crate) fn redraw(cx: &mut VisualTestContext) {
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
}

pub(crate) fn has(cx: &mut VisualTestContext, id: impl Into<gpui_kit::ElementId>) -> bool {
    let id = id.into();
    cx.update(|window, _| window.try_find(id).is_some())
}

/// The accessible name of the element `id`.
pub(crate) fn label(
    cx: &mut VisualTestContext,
    id: impl Into<gpui_kit::ElementId>,
) -> Option<String> {
    let id = id.into();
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

/// Sends the key-down and key-up events of `key` without drawing between
/// them. The caller draws the frame that settles the result.
pub(crate) fn send_key(window: &mut Window, key: &str, cx: &mut App) {
    let key = Keystroke::parse_with_os(key, cx.platform_info().os)
        .unwrap_or_else(|error| panic!("invalid test keystroke: {error}"));
    let key = if matches!(key.key.as_str(), "enter" | "tab") {
        window.dispatch_event(
            PlatformInput::KeyDown(KeyDownEvent {
                keystroke: key.clone(),
                is_held: false,
                prefer_character_input: false,
            }),
            cx,
        );
        key
    } else {
        let key = key.with_simulated_ime();
        window.dispatch_keystroke(key.clone(), cx);
        key
    };
    window.dispatch_event(PlatformInput::KeyUp(KeyUpEvent { keystroke: key }), cx);
}

pub(crate) fn press(cx: &mut VisualTestContext, key: &str) {
    cx.update(|window, cx| send_key(window, key, cx));
    render(cx);
}

/// Sends the native pointer events of a click or double click at `id`'s
/// centre, with the window's current modifiers, without drawing between them.
fn pointer_click(window: &mut Window, id: ElementId, count: usize, cx: &mut App) {
    let target = window.find(id);
    assert!(target.visible(), "target is not visible: {target:?}");
    let position = target.bounds().center();
    let modifiers = window.modifiers();
    window.dispatch_event(
        PlatformInput::MouseMove(MouseMoveEvent {
            position,
            pressed_button: None,
            modifiers,
        }),
        cx,
    );
    for click_count in 1..=count {
        window.dispatch_event(
            PlatformInput::MouseDown(MouseDownEvent {
                button: MouseButton::Left,
                position,
                modifiers,
                click_count,
                first_mouse: false,
            }),
            cx,
        );
        window.dispatch_event(
            PlatformInput::MouseUp(MouseUpEvent {
                button: MouseButton::Left,
                position,
                modifiers,
                click_count,
            }),
            cx,
        );
    }
}

pub(crate) fn click(cx: &mut VisualTestContext, id: impl Into<gpui_kit::ElementId>) {
    let id = id.into();
    cx.update(|window, cx| pointer_click(window, id, 1, cx));
    cx.run_until_parked();
}

/// Clicks decision `id`'s row, at its lanes.
pub(crate) fn click_row(cx: &mut VisualTestContext, id: &str) {
    click(cx, lanes::lanes_id(&listing::row_key(id)));
}

pub(crate) fn double_click_row(cx: &mut VisualTestContext, id: &str) {
    let lanes = lanes::lanes_id(&listing::row_key(id));
    let lanes = ElementId::from(lanes);
    cx.update(|window, cx| pointer_click(window, lanes, 2, cx));
    cx.run_until_parked();
}

/// Selects decision `id`'s row as the list keys do.
pub(crate) fn select(board: &Entity<Decisions>, id: &str, cx: &mut VisualTestContext) {
    let key = listing::row_key(id);
    board.update(cx, |board, cx| {
        shared_list::update(board, cx, |list| list.select(key))
    });
    render(cx);
}

pub(crate) fn selected(board: &Entity<Decisions>, cx: &mut VisualTestContext) -> Option<String> {
    cx.update(|_, cx| board.read(cx).list().selected().map(ToString::to_string))
}

/// The list keys of the rows drawn, in order.
pub(crate) fn rows(board: &Entity<Decisions>, cx: &mut VisualTestContext) -> Vec<String> {
    cx.update(|_, cx| {
        let list = board.read(cx).list();
        list.visible_keys()
            .into_iter()
            .filter(|key| listing::decision_id(key).is_some())
            .map(|key| key.to_string())
            .collect()
    })
}

/// What the Space asked the shell for.
#[derive(Default)]
pub(crate) struct Events {
    pub(crate) navigations: Vec<BoardNavigation>,
    pub(crate) notices: Vec<String>,
}

pub(crate) fn observe(
    board: &Entity<Decisions>,
    cx: &mut VisualTestContext,
) -> (Rc<RefCell<Events>>, Subscription) {
    let events = Rc::new(RefCell::new(Events::default()));
    let received = events.clone();
    let subscription = cx.update(|_, cx| {
        cx.subscribe(board, move |_, event, _| match event {
            DashboardEvent::Navigate(navigation) => {
                received.borrow_mut().navigations.push(navigation.clone());
            }
            DashboardEvent::Toast(toast) => {
                received.borrow_mut().notices.push(toast.text.to_string());
            }
            _ => {}
        })
    });
    (events, subscription)
}
