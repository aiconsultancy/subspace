//! Native pointer input and toolbar navigation helpers for the Projects tests.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    App, Bounds, ElementId, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, Pixels,
    PlatformInput, Point, VisualTestContext, Window, px,
};

use subspace_framework::dashboard::workspace::PANE_MIN_WIDTH_PX;

use crate::ProjectSection;

use super::{LEADING_SIDE, redraw, settle};

/// Sends the native pointer events of a click or double click at `id`'s
/// centre, with the window's current modifiers, without drawing between
/// them. The caller draws the frame that settles the result.
pub(crate) fn pointer_click(window: &mut Window, id: impl Into<ElementId>, cx: &mut App) {
    let id = id.into();
    let target = window.find(id);
    assert!(target.visible(), "target is not visible: {target:?}");
    pointer_click_at(window, target.bounds().center(), cx);
}

/// Sends native pointer events at `position` with the current modifiers.
pub(crate) fn pointer_click_at(window: &mut Window, position: Point<Pixels>, cx: &mut App) {
    let modifiers = window.modifiers();
    window.dispatch_event(
        PlatformInput::MouseMove(MouseMoveEvent {
            position,
            pressed_button: None,
            modifiers,
        }),
        cx,
    );
    window.dispatch_event(
        PlatformInput::MouseDown(MouseDownEvent {
            button: MouseButton::Left,
            position,
            modifiers,
            click_count: 1,
            first_mouse: false,
        }),
        cx,
    );
    window.dispatch_event(
        PlatformInput::MouseUp(MouseUpEvent {
            button: MouseButton::Left,
            position,
            modifiers,
            click_count: 1,
        }),
        cx,
    );
}

/// Sends the native pointer events of one click at `id` and draws the frame
/// that shows its result.
pub(crate) fn click_and_draw(window: &mut Window, id: impl Into<ElementId>, cx: &mut App) {
    pointer_click(window, id, cx);
    window.render_frame(cx);
}

/// Sends one native click at `position` and draws the frame that shows it.
pub(crate) fn click_at_and_draw(window: &mut Window, position: Point<Pixels>, cx: &mut App) {
    pointer_click_at(window, position, cx);
    window.render_frame(cx);
}

/// Clicks `id` through native pointer events and lets the result settle.
pub(crate) fn fast_click(view: &mut VisualTestContext, id: impl Into<ElementId>) {
    let id = id.into();
    view.update(|window, cx| pointer_click(window, id, cx));
    settle(view);
}

/// The entries of the open overflow menu.
fn menu_labels(window: &mut gpui_kit::Window) -> Vec<String> {
    let menu = window.within("popup-menu");
    (0usize..16)
        .filter_map(|index| menu.try_find(index))
        .filter_map(|item| item.label().map(|label| label.to_string()))
        .collect()
}

/// Chooses `section` in the toolbar's view menu.
pub(crate) fn choose_view(section: ProjectSection, view: &mut VisualTestContext) {
    let index = ProjectSection::ALL.iter().position(|item| *item == section);
    view.update(|window, cx| click_and_draw(window, "projects-view-button", cx));
    settle(view);
    view.update(|window, cx| click_and_draw(window, ("menu-option", index.unwrap()), cx));
    settle(view);
}

/// Opens the leading side's overflow menu and chooses `entry` in it.
pub(crate) fn choose(entry: &str, view: &mut VisualTestContext) {
    view.update(|window, cx| {
        let trigger = window
            .within(LEADING_SIDE)
            .find("overflow-toolbar-button")
            .bounds();
        click_at_and_draw(window, trigger.center(), cx);
        let menu = window.within("popup-menu");
        let index = (0usize..16)
            .find(|index| {
                menu.try_find(*index)
                    .is_some_and(|item| item.label().is_some_and(|label| label == entry))
            })
            .unwrap_or_else(|| panic!("{entry} is in the overflow menu"));
        let item = window.within("popup-menu").find(index).bounds();
        click_at_and_draw(window, item.center(), cx);
    });
    settle(view);
}

/// Checks that each of `controls`, an id and its overflow menu entry, is
/// wholly inside the toolbar's `side` or listed in that side's overflow
/// menu, and returns the entries of those in the menu.
pub(crate) fn reachable(
    side: &'static str,
    controls: &[(&'static str, &'static str)],
    cx: &mut VisualTestContext,
) -> Vec<&'static str> {
    let hidden = cx.update(|window, _| {
        let pane = window.find("workspace-pane").bounds();
        assert!(pane.size.width <= px(PANE_MIN_WIDTH_PX + 1.), "{pane:?}");
        let area = window.find(side).bounds();
        let inside = |part: Bounds<Pixels>| {
            part.left() >= area.left()
                && part.right() <= area.right()
                && part.top() >= area.top()
                && part.bottom() <= area.bottom()
        };
        let mut hidden = Vec::new();
        for (id, entry) in controls {
            match window.try_find(*id) {
                Some(control) => {
                    let bounds = control.bounds();
                    assert!(control.visible(), "{id}");
                    assert!(inside(bounds), "{id} at {bounds:?} in {side} {area:?}");
                }
                None => hidden.push(*entry),
            }
        }
        if !hidden.is_empty() {
            let chevron = window.within(side).find("overflow-toolbar-button").bounds();
            assert!(
                inside(chevron),
                "{side}'s menu button {chevron:?} in {area:?}"
            );
        }
        hidden
    });
    if !hidden.is_empty() {
        let open_menu = |cx: &mut VisualTestContext| {
            let bounds =
                cx.update(|window, _| window.within(side).find("overflow-toolbar-button").bounds());
            cx.update(|window, cx| pointer_click_at(window, bounds.center(), cx));
            redraw(cx);
        };
        open_menu(cx);
        cx.update(|window, _| {
            let labels = menu_labels(window);
            for entry in &hidden {
                assert!(
                    labels.iter().any(|label| label == entry),
                    "{entry} in {side}'s {labels:?}"
                );
            }
        });
        open_menu(cx);
    }
    hidden
}
