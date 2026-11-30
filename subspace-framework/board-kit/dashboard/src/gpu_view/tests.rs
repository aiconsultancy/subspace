//! View-level checks with a probe in place of the render thread: frames are
//! requested only on demand, images are replaced, input becomes events.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use futures::channel::mpsc::{UnboundedSender, unbounded};
use gpui_kit::{
    AppContext as _, Context, Entity, IntoElement, ParentElement as _, Render, RenderImage,
    Styled as _, TestAppContext, VisualTestContext, Window, WindowVisibility, div, px,
};

use super::worker::{Command, FrameDone, Link, Presented, WorkerEvent};
use super::{DeviceSize, GpuStatus, GpuView, GpuViewEvent};

mod input;

const VIEW_WIDTH: f32 = 200.;
const VIEW_HEIGHT: f32 = 100.;

struct Host {
    view: Entity<GpuView>,
    shown: bool,
    width: f32,
}

impl Render for Host {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let host = div().w(px(self.width)).h(px(VIEW_HEIGHT));
        if self.shown {
            host.child(self.view.clone())
        } else {
            host
        }
    }
}

struct Empty;

impl Render for Empty {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
    }
}

// qual:allow(srp, god_struct) reason: "The fixture holds both ends of the probe: the commands the view sends and the events the test sends back."
struct Fixture {
    host: Entity<Host>,
    view: Entity<GpuView>,
    commands: Rc<RefCell<Vec<Command>>>,
    events: UnboundedSender<WorkerEvent>,
    heard: Rc<RefCell<Vec<GpuViewEvent>>>,
}

impl Fixture {
    fn renders(&self) -> Vec<DeviceSize> {
        self.commands
            .borrow()
            .iter()
            .filter_map(|command| match command {
                Command::Render(request) => Some(request.size),
                _ => None,
            })
            .collect()
    }

    fn scenes(&self) -> usize {
        self.commands
            .borrow()
            .iter()
            .filter(|command| matches!(command, Command::Scene(_)))
            .count()
    }

    fn deliver(&self, image: Arc<RenderImage>, animating: bool, cx: &mut VisualTestContext) {
        _ = self.events.unbounded_send(WorkerEvent::Frame(FrameDone {
            presented: Presented::Image(image),
            animating,
            elapsed: Duration::from_millis(1),
        }));
        settle(cx);
    }
}

fn settle(cx: &mut VisualTestContext) {
    for _ in 0..4 {
        cx.update(|window, cx| window.draw(cx).clear(cx));
        cx.run_until_parked();
    }
}

fn image(byte: u8) -> Arc<RenderImage> {
    let pixels = vec![byte; 4 * 4 * 4];
    let buffer = image::RgbaImage::from_raw(4, 4, pixels).expect("fixture size");
    Arc::new(RenderImage::new(vec![image::Frame::new(buffer)]))
}

fn mount(cx: &mut TestAppContext) -> (Fixture, &mut VisualTestContext) {
    cx.update(gpui_kit::init);
    let commands = Rc::new(RefCell::new(Vec::new()));
    let (events, inbox) = unbounded();
    let heard = Rc::new(RefCell::new(Vec::new()));
    let probe = commands.clone();
    let (host, cx) = cx.add_window_view(|window, cx| {
        let view = cx.new(|cx| {
            GpuView::with_link(
                "gpu-view-test".into(),
                "Test scene".into(),
                (Link::Probe(probe), inbox),
                window,
                cx,
            )
        });
        Host {
            view,
            shown: true,
            width: VIEW_WIDTH,
        }
    });
    let view = host.read_with(cx, |host, _| host.view.clone());
    let sink = heard.clone();
    cx.update(|_, cx| {
        cx.subscribe(&view, move |_, event: &GpuViewEvent, _| {
            sink.borrow_mut().push(event.clone());
        })
        .detach();
    });
    settle(cx);
    let fixture = Fixture {
        host,
        view,
        commands,
        events,
        heard,
    };
    (fixture, cx)
}

#[gpui_kit::test]
fn an_idle_view_renders_once_and_then_nothing(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    assert_eq!(fixture.renders().len(), 1, "the first frame");
    fixture.deliver(image(1), false, cx);
    for _ in 0..10 {
        settle(cx);
    }
    assert_eq!(fixture.renders().len(), 1, "no frame while idle");
    let stats = fixture.view.read_with(cx, |view, _| view.stats());
    assert_eq!((stats.requested, stats.rendered), (1, 1));
}

#[gpui_kit::test]
fn a_new_scene_renders_one_frame(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    fixture.deliver(image(1), false, cx);
    fixture
        .view
        .update(cx, |view, cx| view.set_scene(7_u32, cx));
    settle(cx);
    assert_eq!(fixture.scenes(), 1);
    assert_eq!(fixture.renders().len(), 2);
    fixture.deliver(image(2), false, cx);
    assert_eq!(fixture.renders().len(), 2);
}

#[gpui_kit::test]
fn animation_continues_frame_by_frame_until_idle(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    fixture.deliver(image(1), true, cx);
    assert_eq!(fixture.renders().len(), 2);
    fixture.deliver(image(2), true, cx);
    assert_eq!(fixture.renders().len(), 3);
    fixture.deliver(image(3), false, cx);
    settle(cx);
    assert_eq!(fixture.renders().len(), 3);
}

#[gpui_kit::test]
fn a_hidden_view_renders_nothing_until_shown(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    fixture.deliver(image(1), true, cx);
    assert_eq!(fixture.renders().len(), 2);
    fixture.deliver(image(2), true, cx);
    fixture.host.update(cx, |host, cx| {
        host.shown = false;
        cx.notify();
    });
    settle(cx);
    let hidden = fixture.renders().len();
    fixture.deliver(image(3), true, cx);
    fixture
        .view
        .update(cx, |view, cx| view.set_scene(1_u32, cx));
    for _ in 0..5 {
        settle(cx);
    }
    assert_eq!(fixture.renders().len(), hidden, "nothing while hidden");
    fixture.host.update(cx, |host, cx| {
        host.shown = true;
        cx.notify();
    });
    settle(cx);
    assert_eq!(fixture.renders().len(), hidden + 1);
}

#[gpui_kit::test]
fn an_occluded_window_pauses_animation(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    fixture.deliver(image(1), true, cx);
    let shown = fixture.renders().len();
    cx.simulate_visibility_change(WindowVisibility::Hidden);
    fixture.deliver(image(2), true, cx);
    for _ in 0..5 {
        settle(cx);
    }
    assert_eq!(
        fixture.renders().len(),
        shown,
        "no animation while occluded"
    );
    cx.simulate_visibility_change(WindowVisibility::Visible);
    settle(cx);
    assert_eq!(fixture.renders().len(), shown + 1);
}

#[gpui_kit::test]
fn resizing_and_rescaling_render_at_the_new_device_size(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    let scale = cx.update(|window, _| window.scale_factor());
    let first = fixture.renders()[0];
    assert_eq!(
        first,
        DeviceSize::new(
            (VIEW_WIDTH * scale).ceil() as u32,
            (VIEW_HEIGHT * scale).ceil() as u32
        )
    );
    fixture.deliver(image(1), false, cx);
    fixture.host.update(cx, |host, cx| {
        host.width = VIEW_WIDTH * 1.5;
        cx.notify();
    });
    settle(cx);
    assert_eq!(fixture.renders().len(), 2);
    assert_eq!(
        fixture.renders()[1].width,
        (VIEW_WIDTH * 1.5 * scale).ceil() as u32
    );
    fixture.deliver(image(2), false, cx);
    cx.simulate_scale_factor_change(scale * 2.);
    settle(cx);
    let renders = fixture.renders();
    assert_eq!(renders.len(), 3);
    assert_eq!(renders[2].height, (VIEW_HEIGHT * scale * 2.).ceil() as u32);
}

#[gpui_kit::test]
fn a_new_image_takes_the_old_one_out_of_the_atlas(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    let first = image(1);
    fixture.deliver(first.clone(), false, cx);
    assert!(cx.update(|window, _| window.has_image_atlas_entry(&first)));
    let second = image(2);
    fixture.deliver(second.clone(), false, cx);
    cx.update(|window, _| {
        assert!(window.has_image_atlas_entry(&second));
        assert!(!window.has_image_atlas_entry(&first));
    });
}

#[gpui_kit::test]
fn releasing_the_view_takes_its_image_out_of_the_atlas(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    let shown = image(1);
    fixture.deliver(shown.clone(), false, cx);
    assert!(cx.update(|window, _| window.has_image_atlas_entry(&shown)));
    drop(fixture);
    cx.update(|window, cx| {
        window.replace_root(cx, |_, _| Empty);
    });
    settle(cx);
    assert!(
        !cx.update(|window, _| window.has_image_atlas_entry(&shown)),
        "the released view drops its image from GPUI's atlas"
    );
}

#[gpui_kit::test]
fn a_failed_device_stops_requests_and_reports_why(cx: &mut TestAppContext) {
    let (fixture, cx) = mount(cx);
    _ = fixture
        .events
        .unbounded_send(WorkerEvent::Failed("No graphics adapter".into()));
    settle(cx);
    fixture.view.update(cx, |view, cx| view.request_frame(cx));
    settle(cx);
    assert_eq!(fixture.renders().len(), 1);
    assert!(
        fixture
            .heard
            .borrow()
            .contains(&GpuViewEvent::Status(GpuStatus::Unavailable(
                "No graphics adapter".into()
            )))
    );
}
