//! `GpuView`: a Space's own GPU rendering, drawn with wgpu inside the GPUI
//! window.
//!
//! GPUI has no hook for custom shaders. A `GpuView` owns a renderer, a
//! [`GpuRenderer`] that a Space writes with wgpu, and runs it on a render
//! thread of its own with the process's shared wgpu device. It renders only
//! on demand: for its first frame, after [`GpuView::set_scene`] or
//! [`GpuView::request_frame`], after a resize or a new scale factor, and for
//! as long as the renderer says it animates. It stops while it is not
//! drawn: its Space hidden, scrolled out of view or clipped away, or its
//! window occluded or minimised (a changed scene still renders once there,
//! animation waits). An idle view costs no CPU or GPU time.
//!
//! On macOS the frame is drawn without a copy. The render thread renders
//! into an sRGB texture, converts it on the GPU into one of three
//! IOSurface-backed `420f` pixel buffers (full-range BT.601, the only format
//! GPUI Fast's `paint_surface` draws), waits for the GPU and publishes it;
//! the view paints the newest with `Window::paint_surface`. A buffer is
//! written only when it is neither the newest published nor one of the last
//! two painted, and while no IOSurface user still holds it. The render
//! thread reserves a buffer before it renders, so a busy ring retries the
//! reservation rather than the frame. On Windows and Linux, where GPUI does
//! not share its device, and on macOS when an IOSurface cannot be made, the
//! frame is read back and painted as a BGRA image; each new image replaces
//! the last, which leaves GPUI's atlas.
//!
//! Input goes to the owner as [`GpuViewEvent`]s: pointer drags, scrolls
//! when the owner opts in, clicks and hover changes, the last two with the
//! hit that the owner's [`GpuView::set_hit_test`] hook finds under the
//! pointer, and keys while the view has the focus. The view itself is one
//! focusable element, in the tab order, with an accessible name; a Space
//! that shows a 3D view also offers its content as a list that the keyboard
//! and a screen reader reach.

mod device;
mod element;
mod readback;
mod schedule;
#[cfg(target_os = "macos")]
mod surface;
mod worker;

#[cfg(test)]
mod gpu_tests;
#[cfg(test)]
mod tests;

use std::any::Any;
use std::rc::Rc;
use std::time::{Duration, Instant};

pub use ::bytemuck;
pub use ::glam;
pub use ::wgpu;
use futures::StreamExt as _;
use futures::channel::mpsc::UnboundedReceiver;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    App, Context, ElementId, EventEmitter, FocusHandle, Focusable, InteractiveElement as _,
    IntoElement, KeyDownEvent, Keystroke, ParentElement as _, Pixels, Point, Render, SharedString,
    Size, StatefulInteractiveElement as _, Styled as _, Subscription, Task, Window, div,
};

use crate::Tokens;
use element::Canvas;
use readback::ImageSlot;
use schedule::{Schedule, Visibility};
use worker::{Command, FrameRequest, Link, Presented, WorkerEvent};

/// The texture format every renderer draws into: sRGB, so shaders write
/// linear colour.
pub const TARGET_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Bgra8UnormSrgb;

const LOG_TARGET: &str = "gpu_view";
/// The aspect ratio of a square.
const SQUARE: f32 = 1.;

/// The device, queue and target format a renderer draws with. A renderer
/// borrows it, so it reads the fields and changes none.
#[derive(Clone)]
pub struct GpuContext {
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    /// The format of the texture [`GpuRenderer::render`] draws into.
    pub format: wgpu::TextureFormat,
}

impl GpuContext {
    pub(crate) fn new(device: wgpu::Device, queue: wgpu::Queue) -> Self {
        Self {
            device,
            queue,
            format: TARGET_FORMAT,
        }
    }
}

/// A size in device pixels.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DeviceSize {
    pub width: u32,
    pub height: u32,
}

impl DeviceSize {
    pub fn new(width: u32, height: u32) -> Self {
        Self { width, height }
    }

    /// Width over height, square for an empty size.
    pub fn aspect(self) -> f32 {
        if self.height == 0 {
            SQUARE
        } else {
            self.width as f32 / self.height as f32
        }
    }
}

/// What a renderer knows about the frame it draws.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameInput {
    /// The target's size in device pixels.
    pub size: DeviceSize,
    /// Device pixels per logical pixel.
    pub scale_factor: f32,
    /// Time since the view's render thread started.
    pub time: Duration,
    /// Time since the previous frame, zero for the first.
    pub delta: Duration,
    /// Frames rendered before this one.
    pub index: u64,
    /// The system asks for reduced motion: cut, do not animate.
    pub reduce_motion: bool,
}

/// What a frame says about the next one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameOutcome {
    /// The picture is at rest: no frame until something changes.
    Idle,
    /// Something moves: render again at the next paint while shown.
    Animating,
}

/// A Space's renderer. It runs on the view's render thread.
pub trait GpuRenderer: Send + 'static {
    /// What the owner sends with [`GpuView::set_scene`].
    type Scene: Send + 'static;

    /// Builds the renderer's pipelines on the shared device.
    fn new(gpu: &GpuContext) -> Self
    where
        Self: Sized;

    /// The target is now `size`: before the first frame and after each change.
    fn resize(&mut self, gpu: &GpuContext, size: DeviceSize);

    /// The owner's newest scene. A frame follows.
    fn update(&mut self, scene: Self::Scene);

    /// Draws one frame into `target`, a [`GpuContext::format`] texture of
    /// `input.size`, and submits it. Clear to an opaque colour: the frame
    /// is shown opaque.
    fn render(
        &mut self,
        gpu: &GpuContext,
        input: &FrameInput,
        target: &wgpu::TextureView,
    ) -> FrameOutcome;
}

/// Whether and how a view can draw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GpuStatus {
    /// The render thread is opening the device.
    Starting,
    /// Frames draw. `zero_copy` is the IOSurface path on macOS; otherwise
    /// each frame is read back.
    Ready {
        adapter: SharedString,
        zero_copy: bool,
    },
    /// No frame can be drawn, with the reason. Show the content another way.
    Unavailable(SharedString),
}

/// Counters for measurement and tests.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct FrameStats {
    /// Frames requested from the render thread.
    pub requested: u64,
    /// Frames that arrived.
    pub rendered: u64,
    /// Render thread time of the last frame, GPU wait included.
    pub last_frame: Duration,
    /// The longest frame since the view started.
    pub longest_frame: Duration,
}

/// What the owner hears from its view. Positions are relative to the view's
/// top-left corner, in logical pixels.
#[derive(Debug, Clone, PartialEq)]
pub enum GpuViewEvent {
    Status(GpuStatus),
    /// The hit under the pointer changed.
    Hover(Option<u64>),
    /// A press and release without a drag.
    Click {
        hit: Option<u64>,
        position: Point<Pixels>,
        click_count: usize,
    },
    /// The pointer moved by `delta` with the primary button down.
    Drag {
        delta: Point<Pixels>,
    },
    Scroll {
        delta: Point<Pixels>,
    },
    /// A key went down while the view had the focus.
    Key(Keystroke),
}

/// Finds what is under a point: the owner's projection of its scene. Given
/// the point and the view's size, both in logical pixels.
pub type HitTest = dyn Fn(Point<Pixels>, Size<Pixels>, &App) -> Option<u64>;

/// The pointer's state between events.
#[derive(Debug, Default)]
struct Pointer {
    pressed_at: Option<Point<Pixels>>,
    last: Point<Pixels>,
    dragging: bool,
    hover: Option<u64>,
}

/// A pointer must move this far before a press becomes a drag.
const DRAG_THRESHOLD_PX: f32 = 3.;

/// The frame on show.
enum Shown {
    None,
    #[cfg(target_os = "macos")]
    Surface(surface::Published),
    Image(ImageSlot),
}

/// A view of a [`GpuRenderer`]'s frames. Create it with
/// `cx.new(|cx| GpuView::new::<MyRenderer>(id, label, window, cx))` and put
/// the entity in the element tree; subscribe to its [`GpuViewEvent`]s.
// qual:allow(srp, god_struct) reason: "One GPUI entity owns the render link, the frame schedule, the frame on show and the pointer state; they change together on every frame and event."
pub struct GpuView {
    id: ElementId,
    label: SharedString,
    focus: FocusHandle,
    link: Link,
    schedule: Schedule,
    status: GpuStatus,
    shown: Shown,
    /// The size and scale of the last request: a new one invalidates.
    requested: Option<(DeviceSize, u32)>,
    pointer: Pointer,
    hit_test: Option<Rc<HitTest>>,
    capture_scroll: bool,
    stats: FrameStats,
    activity: schedule::Activity,
    _events: Task<()>,
    _visibility: Subscription,
    _release: Subscription,
}

impl EventEmitter<GpuViewEvent> for GpuView {}

impl Focusable for GpuView {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl GpuView {
    /// A view that renders with `R` on a render thread of its own. `label`
    /// is its accessible name. Under GPUI's test scheduler there is no
    /// render thread: the view stays `Starting` and draws nothing.
    pub fn new<R: GpuRenderer>(
        id: impl Into<ElementId>,
        label: impl Into<SharedString>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let channel = worker::spawn::<R>(cx.is_test());
        Self::with_link(id.into(), label.into(), channel, window, cx)
    }

    /// The view over `channel`: the link that carries commands to the render
    /// thread, and the events that come back.
    fn with_link(
        id: ElementId,
        label: SharedString,
        (link, events): (Link, UnboundedReceiver<WorkerEvent>),
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let task = cx.spawn(async move |this, cx| {
            let mut events = events;
            while let Some(event) = events.next().await {
                if this.update(cx, |view, cx| view.handle(event, cx)).is_err() {
                    break;
                }
            }
        });
        let visibility = cx.observe_window_visibility(window, |view, _, window, cx| {
            if window.is_visible() && view.schedule.is_animating() {
                cx.notify();
            }
        });
        let release = cx.on_release_in(window, |view, window, _| {
            if let Shown::Image(slot) = &mut view.shown {
                for image in slot.all_images() {
                    _ = window.drop_image(image);
                }
            }
        });
        Self {
            id,
            label,
            focus: cx.focus_handle().tab_stop(true),
            link,
            schedule: Schedule::default(),
            status: GpuStatus::Starting,
            shown: Shown::None,
            requested: None,
            pointer: Pointer::default(),
            hit_test: None,
            capture_scroll: false,
            stats: FrameStats::default(),
            activity: schedule::Activity::default(),
            _events: task,
            _visibility: visibility,
            _release: release,
        }
    }

    /// Sends the renderer a new scene and asks for a frame. A scene of
    /// another type than the renderer's `Scene` is dropped with a warning.
    pub fn set_scene<S: Send + 'static>(&mut self, scene: S, cx: &mut Context<Self>) {
        self.link
            .send(Command::Scene(Box::new(scene) as Box<dyn Any + Send>));
        self.request_frame(cx);
    }

    /// Asks for a frame at the next paint.
    pub fn request_frame(&mut self, cx: &mut Context<Self>) {
        self.schedule.invalidate();
        cx.notify();
    }

    /// Finds the hit under the pointer for hover and click events.
    // qual:api - a Space with clickable content sets it.
    // qual:allow(dry, boilerplate) reason: "The view owns its hit test; a Space sets it and never reads it back."
    pub fn set_hit_test(
        &mut self,
        hit_test: impl Fn(Point<Pixels>, Size<Pixels>, &App) -> Option<u64> + 'static,
    ) {
        self.hit_test = Some(Rc::new(hit_test));
    }

    /// The accessible name, such as what the scene shows.
    pub fn set_label(&mut self, label: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.label = label.into();
        cx.notify();
    }

    /// Whether scroll gestures over the view reach the owner. Off by
    /// default, so the parent still scrolls; a view that zooms on scroll
    /// turns it on.
    // qual:api - a Space that zooms on scroll opts in; the cube leaves it off.
    // qual:allow(dry, boilerplate) reason: "The field stays private so the view owns its input policy; a Space opts in through this setter."
    pub fn set_capture_scroll(&mut self, capture: bool) {
        self.capture_scroll = capture;
    }

    /// Whether the renderer is starting, running or unavailable.
    // qual:allow(dry, boilerplate) reason: "The view owns its status and reports changes as events; a public field would let a Space overwrite it."
    pub fn status(&self) -> &GpuStatus {
        &self.status
    }

    /// Counts of the frames drawn so far.
    // qual:allow(dry, boilerplate) reason: "The view owns its frame counts; a public field would let a Space overwrite them."
    pub fn stats(&self) -> FrameStats {
        self.stats
    }

    /// Whether the last frame said it animates.
    pub fn is_animating(&self) -> bool {
        self.schedule.is_animating()
    }

    /// The hit under the pointer, as of the last hover event.
    pub fn hovered(&self) -> Option<u64> {
        self.pointer.hover
    }

    fn handle(&mut self, event: WorkerEvent, cx: &mut Context<Self>) {
        match event {
            WorkerEvent::Started(status) => self.set_status(status, cx),
            WorkerEvent::Frame(frame) => self.show(frame, cx),
            WorkerEvent::Failed(reason) => {
                self.schedule.stop();
                self.set_status(GpuStatus::Unavailable(reason.into()), cx);
            }
        }
    }

    fn set_status(&mut self, status: GpuStatus, cx: &mut Context<Self>) {
        self.status = status.clone();
        cx.emit(GpuViewEvent::Status(status));
        cx.notify();
    }

    fn show(&mut self, frame: worker::FrameDone, cx: &mut Context<Self>) {
        self.schedule.finished(frame.animating);
        self.stats.rendered += 1;
        self.stats.last_frame = frame.elapsed;
        self.stats.longest_frame = self.stats.longest_frame.max(frame.elapsed);
        if let Some(line) = self.activity.record(frame.elapsed, Instant::now()) {
            subspace_core::log::Logger::new(LOG_TARGET).info(format!("{}: {line}", self.id));
        }
        match frame.presented {
            #[cfg(target_os = "macos")]
            Presented::Surface(published) => self.shown = Shown::Surface(published),
            Presented::Image(image) => match &mut self.shown {
                Shown::Image(slot) => slot.replace(image),
                _ => self.shown = Shown::Image(ImageSlot::new(image)),
            },
        }
        cx.notify();
    }

    /// At paint: asks for a frame when one is due.
    fn before_paint(
        &mut self,
        size: DeviceSize,
        scale_factor: f32,
        visibility: Visibility,
        reduce_motion: bool,
    ) {
        let key = (size, scale_factor.to_bits());
        if self.requested.is_some_and(|requested| requested != key) {
            self.schedule.invalidate();
        }
        if matches!(self.status, GpuStatus::Unavailable(_)) || !self.schedule.take(visibility) {
            return;
        }
        self.requested = Some(key);
        self.stats.requested += 1;
        self.link.send(Command::Render(FrameRequest {
            size,
            scale_factor,
            reduce_motion,
        }));
    }

    /// After a surface painted: tells the render thread which buffer GPUI
    /// may now read.
    #[cfg(target_os = "macos")]
    fn painted_slot(&mut self, slot: usize) {
        self.link.send(Command::Painted(slot));
    }

    fn pointer_down(&mut self, position: Point<Pixels>, window: &mut Window, cx: &mut App) {
        window.focus(&self.focus, cx);
        self.pointer.pressed_at = Some(position);
        self.pointer.last = position;
        self.pointer.dragging = false;
    }

    fn pointer_moved(
        &mut self,
        position: Point<Pixels>,
        size: Size<Pixels>,
        cx: &mut Context<Self>,
    ) {
        let delta = position - self.pointer.last;
        self.pointer.last = position;
        if let Some(pressed_at) = self.pointer.pressed_at {
            let moved = position - pressed_at;
            let far = f32::from(moved.x).hypot(f32::from(moved.y)) >= DRAG_THRESHOLD_PX;
            if self.pointer.dragging || far {
                let delta = if self.pointer.dragging { delta } else { moved };
                self.pointer.dragging = true;
                cx.emit(GpuViewEvent::Drag { delta });
            }
            return;
        }
        let hit = self.find_hit(position, size, cx);
        self.set_hover(hit, cx);
    }

    fn pointer_up(
        &mut self,
        position: Point<Pixels>,
        size: Size<Pixels>,
        click_count: usize,
        cx: &mut Context<Self>,
    ) {
        let pressed = self.pointer.pressed_at.take().is_some();
        let dragged = std::mem::take(&mut self.pointer.dragging);
        if pressed && !dragged {
            let hit = self.find_hit(position, size, cx);
            cx.emit(GpuViewEvent::Click {
                hit,
                position,
                click_count,
            });
        }
    }

    fn pointer_left(&mut self, cx: &mut Context<Self>) {
        if self.pointer.pressed_at.is_none() {
            self.set_hover(None, cx);
        }
    }

    fn find_hit(&self, position: Point<Pixels>, size: Size<Pixels>, cx: &App) -> Option<u64> {
        self.hit_test.as_ref()?(position, size, cx)
    }

    fn set_hover(&mut self, hit: Option<u64>, cx: &mut Context<Self>) {
        if self.pointer.hover != hit {
            self.pointer.hover = hit;
            cx.emit(GpuViewEvent::Hover(hit));
            cx.notify();
        }
    }
}

impl Render for GpuView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let tokens = Tokens::current(cx);
        let focused = self.focus.is_focused(window);
        div()
            .id(self.id.clone())
            .size_full()
            .relative()
            .bg(tokens.bg)
            .track_focus(&self.focus)
            .role(gpui_kit::accesskit::Role::Canvas)
            .aria_label(self.label.clone())
            .on_key_down(cx.listener(|_, event: &KeyDownEvent, _, cx| {
                cx.emit(GpuViewEvent::Key(event.keystroke.clone()));
            }))
            .child(Canvas::new(cx.entity()))
            .when(focused, |this| {
                this.child(
                    div()
                        .absolute()
                        .inset_0()
                        .border_2()
                        .border_color(tokens.accent),
                )
            })
    }
}
