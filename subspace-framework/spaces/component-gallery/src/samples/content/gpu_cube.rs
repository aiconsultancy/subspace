//! `gpu_view::GpuView`: a lit cube a renderer draws with wgpu. Drag to
//! orbit it; let go and it coasts to rest, after which the view draws
//! nothing until it is dragged again. With reduced motion it does not
//! coast.

use std::time::Instant;

use gpui_kit::component::v_flex;
use gpui_kit::{
    AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render, SharedString,
    Styled as _, Subscription, Window, div,
};
use subspace_dashboard::Tokens;
use subspace_dashboard::gpu_view::glam::Quat;
use subspace_dashboard::gpu_view::{GpuStatus, GpuView, GpuViewEvent};

use super::super::{Sample, bounded, sample};
use crate::ComponentGallery;

mod renderer;
use renderer::CubeRenderer;

const BOX: (f32, f32) = (420., 260.);
/// Radians per pixel dragged.
const DRAG_TURN: f32 = 0.01;
/// How fast a coasting spin dies away, per second.
const COAST_DECAY: f32 = 3.5;
/// Below this many radians per second the cube is at rest.
const REST: f32 = 0.02;
/// No spin.
const STILL: f32 = 0.;
/// The orientation the cube starts at, in radians.
const START_YAW: f32 = 0.6;
const START_PITCH: f32 = 0.45;
/// The steepest the cube tips towards or away from the camera, in radians.
const MAX_PITCH: f32 = 1.4;
/// The shortest time between drag events a spin is measured over: one
/// frame at 120 Hz.
const MIN_DRAG_SECONDS: f32 = 1. / 120.;
/// A drag this recent still holds the cube: it coasts only after.
const DRAG_HOLD: std::time::Duration = std::time::Duration::from_millis(50);

/// The sample's state: the view and the cube's orientation and spin.
pub(crate) struct GpuCube {
    view: Entity<GpuView>,
    yaw: f32,
    pitch: f32,
    spin: f32,
    last: Instant,
    dragged_at: Instant,
    _events: Subscription,
}

impl GpuCube {
    pub(crate) fn new(window: &mut Window, cx: &mut Context<Self>) -> Self {
        let view = cx.new(|cx| {
            GpuView::new::<CubeRenderer>(
                "gallery-gpu-cube",
                "A lit cube; drag to orbit it",
                window,
                cx,
            )
        });
        let events = cx.subscribe(&view, |this, _, event, cx| this.on_event(event, cx));
        let mut cube = Self {
            view,
            yaw: START_YAW,
            pitch: START_PITCH,
            spin: STILL,
            last: Instant::now(),
            dragged_at: Instant::now(),
            _events: events,
        };
        cube.send(cx);
        cube
    }

    fn on_event(&mut self, event: &GpuViewEvent, cx: &mut Context<Self>) {
        match event {
            GpuViewEvent::Drag { delta } => {
                let (x, y) = (f32::from(delta.x), f32::from(delta.y));
                self.yaw += x * DRAG_TURN;
                self.pitch = (self.pitch + y * DRAG_TURN).clamp(-MAX_PITCH, MAX_PITCH);
                let elapsed = self
                    .dragged_at
                    .elapsed()
                    .as_secs_f32()
                    .max(MIN_DRAG_SECONDS);
                self.spin = if cx.reduce_motion() {
                    STILL
                } else {
                    x * DRAG_TURN / elapsed
                };
                self.dragged_at = Instant::now();
                self.last = self.dragged_at;
                self.send(cx);
            }
            GpuViewEvent::Status(_) => cx.notify(),
            _ => {}
        }
    }

    fn send(&mut self, cx: &mut Context<Self>) {
        let rotation = Quat::from_rotation_x(self.pitch) * Quat::from_rotation_y(self.yaw);
        self.view
            .update(cx, |view, cx| view.set_scene(rotation, cx));
        cx.notify();
    }

    /// Advances the coast; whether the cube still turns. While a drag goes
    /// on, the drag turns it.
    fn coast(&mut self) -> bool {
        let now = Instant::now();
        let elapsed = (now - self.last).as_secs_f32();
        self.last = now;
        if now - self.dragged_at < DRAG_HOLD {
            return true;
        }
        if self.spin.abs() < REST {
            self.spin = STILL;
            return false;
        }
        self.yaw += self.spin * elapsed;
        self.spin *= (-COAST_DECAY * elapsed).exp();
        true
    }

    fn caption(&self, cx: &Context<Self>) -> SharedString {
        let view = self.view.read(cx);
        let stats = view.stats();
        let path = match view.status() {
            GpuStatus::Starting => "starting".to_owned(),
            GpuStatus::Ready { adapter, zero_copy } => {
                let path = if *zero_copy { "zero copy" } else { "read back" };
                format!("{adapter}, {path}")
            }
            GpuStatus::Unavailable(reason) => format!("unavailable: {reason}"),
        };
        format!(
            "{path} · {} frames · last {:.1} ms",
            stats.rendered,
            stats.last_frame.as_secs_f64() * 1000.
        )
        .into()
    }
}

impl Render for GpuCube {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.spin != STILL && self.coast() {
            let rotation = Quat::from_rotation_x(self.pitch) * Quat::from_rotation_y(self.yaw);
            self.view
                .update(cx, |view, cx| view.set_scene(rotation, cx));
            window.request_animation_frame();
        }
        let tokens = Tokens::current(cx);
        v_flex()
            .size_full()
            .child(div().flex_1().min_h_0().child(self.view.clone()))
            .child(
                div()
                    .px(tokens.pad_x)
                    .py_1()
                    .text_size(tokens.caption_size())
                    .text_color(tokens.muted)
                    .child(self.caption(cx)),
            )
    }
}

pub(crate) fn samples(
    gallery: &ComponentGallery,
    tokens: &Tokens,
    _: &mut Window,
    _: &mut Context<ComponentGallery>,
) -> Vec<Sample> {
    vec![sample(
        "Drag to orbit; it coasts to rest, then draws nothing",
        bounded(BOX, tokens, gallery.retained.gpu_cube.clone()),
    )]
}
