//! The element that paints a `GpuView`'s newest frame and turns pointer
//! input into its events.

use gpui_kit::{
    App, Bounds, Corners, CursorStyle, Element, ElementId, Entity, GlobalElementId, Hitbox,
    HitboxBehavior, InspectorElementId, LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, Pixels, ScrollEvent, Size, Style, Window, px,
};

use super::schedule::Visibility;
use super::{DeviceSize, GpuView, GpuViewEvent, Shown};

/// Lines scrolled are turned into pixels at this height.
const SCROLL_LINE_PX: f32 = 16.;

pub(crate) struct Canvas {
    view: Entity<GpuView>,
}

impl Canvas {
    pub(crate) fn new(view: Entity<GpuView>) -> Self {
        Self { view }
    }
}

impl Element for Canvas {
    type RequestLayoutState = ();
    type PrepaintState = Hitbox;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        window: &mut Window,
        cx: &mut App,
    ) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = gpui_kit::relative(1.).into();
        style.size.height = gpui_kit::relative(1.).into();
        (window.request_layout(style, None, cx), ())
    }

    fn prepaint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        window: &mut Window,
        _: &mut App,
    ) -> Hitbox {
        window.insert_hitbox(bounds, HitboxBehavior::Normal)
    }

    fn paint(
        &mut self,
        _: Option<&GlobalElementId>,
        _: Option<&InspectorElementId>,
        bounds: Bounds<Pixels>,
        _: &mut (),
        hitbox: &mut Hitbox,
        window: &mut Window,
        cx: &mut App,
    ) {
        paint_frame(&self.view, bounds, window, cx);
        request_frame(&self.view, bounds, window, cx);
        if self.view.read(cx).hovered().is_some() {
            window.set_cursor_style(CursorStyle::PointingHand, hitbox);
        }
        listen(&self.view, bounds, hitbox, window);
    }
}

/// Paints the frame on show: the surface without a copy, or the image.
fn paint_frame(view: &Entity<GpuView>, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    view.update(cx, |view, _| match &mut view.shown {
        Shown::None => {}
        #[cfg(target_os = "macos")]
        Shown::Surface(published) => {
            let slot = published.slot();
            window.paint_surface(bounds, published.buffer());
            view.painted_slot(slot);
        }
        Shown::Image(slot) => {
            let image = slot.current().clone();
            if let Err(error) =
                window.paint_image(bounds, bounds, Corners::default(), image, 0, false)
            {
                subspace_core::log::Logger::new(super::LOG_TARGET)
                    .warn(format!("frame not painted: {error}"));
            }
            for retired in slot.take_retired() {
                _ = window.drop_image(retired);
            }
        }
    });
}

/// Asks for a frame when one is due, at the size the view covers now.
fn request_frame(
    view: &Entity<GpuView>,
    bounds: Bounds<Pixels>,
    window: &mut Window,
    cx: &mut App,
) {
    let scale_factor = window.scale_factor();
    let size = device_size(bounds.size, scale_factor);
    let visible = window.content_mask().bounds.intersect(&bounds).size;
    let visibility = visibility(window.is_visible(), visible, size);
    let reduce_motion = cx.reduce_motion();
    view.update(cx, |view, _| {
        view.before_paint(size, scale_factor, visibility, reduce_motion);
    });
}

/// `size` in whole device pixels.
pub(crate) fn device_size(size: Size<Pixels>, scale_factor: f32) -> DeviceSize {
    let side = |value: Pixels| (f32::from(value) * scale_factor).ceil().max(f32::default()) as u32;
    DeviceSize::new(side(size.width), side(size.height))
}

/// What can be seen of a view whose unclipped part is `visible` (logical
/// pixels) and whose target is `size`.
pub(crate) fn visibility(
    window_visible: bool,
    visible: Size<Pixels>,
    size: DeviceSize,
) -> Visibility {
    let shown_area = visible.width > Pixels::ZERO && visible.height > Pixels::ZERO;
    if !shown_area || size.width <= 1 || size.height <= 1 {
        Visibility::Clipped
    } else if window_visible {
        Visibility::Shown
    } else {
        Visibility::Occluded
    }
}

fn listen(view: &Entity<GpuView>, bounds: Bounds<Pixels>, hitbox: &Hitbox, window: &mut Window) {
    let origin = bounds.origin;
    let size = bounds.size;
    window.on_mouse_event({
        let (view, hitbox) = (view.clone(), hitbox.clone());
        move |event: &MouseDownEvent, phase, window, cx| {
            if phase.bubble() && event.button == MouseButton::Left && hitbox.is_hovered(window) {
                view.update(cx, |view, cx| {
                    view.pointer_down(event.position - origin, window, cx);
                });
                cx.stop_propagation();
            }
        }
    });
    window.on_mouse_event({
        let (view, hitbox) = (view.clone(), hitbox.clone());
        move |event: &MouseMoveEvent, phase, window, cx| {
            if !phase.bubble() {
                return;
            }
            let pressed = view.read(cx).pointer.pressed_at.is_some();
            let position = event.position - origin;
            if pressed || hitbox.is_hovered(window) {
                view.update(cx, |view, cx| view.pointer_moved(position, size, cx));
            } else {
                view.update(cx, |view, cx| view.pointer_left(cx));
            }
        }
    });
    window.on_mouse_event({
        let view = view.clone();
        move |event: &MouseUpEvent, phase, _, cx| {
            if phase.bubble() && event.button == MouseButton::Left {
                let position = event.position - origin;
                view.update(cx, |view, cx| {
                    view.pointer_up(position, size, event.click_count, cx);
                });
            }
        }
    });
    window.on_mouse_event({
        let (view, hitbox) = (view.clone(), hitbox.clone());
        move |event: &ScrollEvent, phase, window, cx| {
            if phase.bubble() && hitbox.is_hovered(window) && view.read(cx).capture_scroll {
                let delta = event.delta.pixel_delta(px(SCROLL_LINE_PX));
                view.update(cx, |_, cx| cx.emit(GpuViewEvent::Scroll { delta }));
                cx.stop_propagation();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use gpui_kit::{px, size};

    use super::{device_size, visibility};
    use crate::gpu_view::DeviceSize;
    use crate::gpu_view::schedule::Visibility;

    #[test]
    fn device_size_follows_the_scale_factor() {
        assert_eq!(
            device_size(size(px(300.), px(200.5)), 2.),
            DeviceSize::new(600, 401)
        );
        assert_eq!(
            device_size(size(px(300.), px(200.)), 1.),
            DeviceSize::new(300, 200)
        );
    }

    #[test]
    fn visibility_reads_the_window_and_the_clip() {
        let target = DeviceSize::new(600, 400);
        let seen = size(px(300.), px(200.));
        assert_eq!(visibility(true, seen, target), Visibility::Shown);
        assert_eq!(visibility(false, seen, target), Visibility::Occluded);
        assert_eq!(
            visibility(true, size(px(300.), px(0.)), target),
            Visibility::Clipped
        );
        assert_eq!(
            visibility(true, seen, DeviceSize::new(1, 400)),
            Visibility::Clipped
        );
    }
}
