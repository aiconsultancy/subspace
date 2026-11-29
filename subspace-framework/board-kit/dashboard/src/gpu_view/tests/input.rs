//! Pointer, scroll and focus checks for the view.

use gpui_kit::{Focusable as _, Modifiers, MouseButton, TestAppContext, point, px};

use super::{VIEW_WIDTH, mount, settle};
use crate::gpu_view::GpuViewEvent;

fn scroll_event(position: gpui_kit::Point<gpui_kit::Pixels>) -> gpui_kit::ScrollEvent {
    gpui_kit::ScrollEvent {
        position,
        delta: gpui_kit::ScrollDelta::Pixels(point(px(0.), px(10.))),
        modifiers: Modifiers::none(),
        touch_phase: gpui_kit::TouchPhase::Moved,
        source: gpui_kit::ScrollSource::Pointer,
    }
}

#[gpui_kit::test]
fn pointer_input_becomes_clicks_drags_and_hover(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    fixture.view.update(cx, |view, _| {
        view.set_hit_test(|position, _, _| (position.x < px(VIEW_WIDTH / 2.)).then_some(42));
    });
    let inside = point(px(20.), px(20.));
    cx.simulate_mouse_move(inside, None, Modifiers::none());
    cx.simulate_click(inside, Modifiers::none());
    cx.simulate_mouse_down(inside, MouseButton::Left, Modifiers::none());
    cx.simulate_mouse_move(
        point(px(60.), px(25.)),
        MouseButton::Left,
        Modifiers::none(),
    );
    cx.simulate_mouse_up(
        point(px(60.), px(25.)),
        MouseButton::Left,
        Modifiers::none(),
    );
    settle(cx);
    let heard = fixture.heard.borrow();
    assert!(heard.contains(&GpuViewEvent::Hover(Some(42))));
    assert!(
        heard
            .iter()
            .any(|event| matches!(event, GpuViewEvent::Click { hit: Some(42), .. }))
    );
    assert!(heard.contains(&GpuViewEvent::Drag {
        delta: point(px(40.), px(5.))
    }));
    let clicks = heard
        .iter()
        .filter(|event| matches!(event, GpuViewEvent::Click { .. }))
        .count();
    assert_eq!(clicks, 1, "a drag is not a click");
}

#[gpui_kit::test]
fn the_view_is_a_tab_stop(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    let tab_stop = fixture
        .view
        .read_with(cx, |view, cx| view.focus_handle(cx).tab_stop);
    assert!(tab_stop, "keyboard users can Tab to the view");
}

#[gpui_kit::test]
fn scroll_reaches_the_owner_only_when_opted_in(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    let inside = point(px(20.), px(20.));
    cx.simulate_mouse_move(inside, None, Modifiers::none());
    cx.simulate_event(scroll_event(inside));
    settle(cx);
    assert!(
        !fixture
            .heard
            .borrow()
            .iter()
            .any(|event| matches!(event, GpuViewEvent::Scroll { .. })),
        "the parent keeps the scroll by default"
    );
    fixture
        .view
        .update(cx, |view, _| view.set_capture_scroll(true));
    cx.simulate_event(scroll_event(inside));
    settle(cx);
    assert!(
        fixture
            .heard
            .borrow()
            .iter()
            .any(|event| matches!(event, GpuViewEvent::Scroll { .. })),
        "the owner receives the scroll it opted into"
    );
}
