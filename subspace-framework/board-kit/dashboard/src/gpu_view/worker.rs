//! The render thread of one `GpuView`: it owns the renderer and the targets,
//! renders the frames the view asks for and sends them back.

use std::any::Any;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::time::{Duration, Instant};

use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use gpui_kit::RenderImage;

use super::readback::{Offscreen, Readback};
use super::{DeviceSize, FrameInput, FrameOutcome, GpuContext, GpuRenderer, GpuStatus};

/// What the view sends its render thread.
pub(crate) enum Command {
    Scene(Box<dyn Any + Send>),
    Render(FrameRequest),
    /// GPUI painted this surface buffer.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    Painted(usize),
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct FrameRequest {
    pub(crate) size: DeviceSize,
    pub(crate) scale_factor: f32,
    pub(crate) reduce_motion: bool,
}

/// What the render thread sends back.
pub(crate) enum WorkerEvent {
    Started(GpuStatus),
    Frame(FrameDone),
    Failed(String),
}

pub(crate) struct FrameDone {
    pub(crate) presented: Presented,
    pub(crate) animating: bool,
    pub(crate) elapsed: Duration,
}

/// A finished frame.
pub(crate) enum Presented {
    #[cfg(target_os = "macos")]
    Surface(super::surface::Published),
    Image(Arc<RenderImage>),
}

/// The view's end of the channel to its render thread.
pub(crate) enum Link {
    Thread(Sender<Command>),
    /// No render thread: GPUI's deterministic test scheduler runs the app,
    /// and a thread of its own would wake it from outside.
    Off,
    /// Tests: the commands, kept.
    #[cfg(test)]
    Probe(std::rc::Rc<std::cell::RefCell<Vec<Command>>>),
}

impl Link {
    pub(crate) fn send(&self, command: Command) {
        match self {
            // A stopped thread has already reported why.
            Self::Thread(sender) => _ = sender.send(command),
            Self::Off => {}
            #[cfg(test)]
            Self::Probe(commands) => commands.borrow_mut().push(command),
        }
    }
}

/// A renderer behind a trait object: scenes arrive as `Any`.
trait AnyRenderer: Send {
    fn resize(&mut self, gpu: &GpuContext, size: DeviceSize);
    fn update(&mut self, scene: Box<dyn Any + Send>) -> bool;
    fn render(
        &mut self,
        gpu: &GpuContext,
        input: &FrameInput,
        target: &wgpu::TextureView,
    ) -> FrameOutcome;
}

impl<R: GpuRenderer> AnyRenderer for R {
    fn resize(&mut self, gpu: &GpuContext, size: DeviceSize) {
        GpuRenderer::resize(self, gpu, size);
    }

    // qual:allow(coupling, deh) reason: "Scenes cross to the render thread as Any; this checked downcast is the one place a scene becomes the renderer's own type."
    fn update(&mut self, scene: Box<dyn Any + Send>) -> bool {
        scene
            .downcast::<R::Scene>()
            .map(|scene| GpuRenderer::update(self, *scene))
            .is_ok()
    }

    fn render(
        &mut self,
        gpu: &GpuContext,
        input: &FrameInput,
        target: &wgpu::TextureView,
    ) -> FrameOutcome {
        GpuRenderer::render(self, gpu, input, target)
    }
}

type Factory = Box<dyn FnOnce(&GpuContext) -> Box<dyn AnyRenderer> + Send>;

/// How long the render thread waits before retrying a frame whose output
/// buffer is still busy.
const RETRY_INTERVAL: Duration = Duration::from_millis(1);

/// Starts the render thread of a view that renders with `R`. With `off`, as
/// under GPUI's test scheduler, it starts nothing: the link drops every
/// command and no event comes back.
pub(crate) fn spawn<R: GpuRenderer>(off: bool) -> (Link, UnboundedReceiver<WorkerEvent>) {
    if off {
        return (Link::Off, unbounded().1);
    }
    let (commands, inbox) = std::sync::mpsc::channel();
    let (events, outbox) = unbounded();
    let factory: Factory = Box::new(|gpu| Box::new(R::new(gpu)));
    let started = std::thread::Builder::new().name("gpu-view".into()).spawn({
        let events = events.clone();
        move || run(factory, &inbox, &events)
    });
    if let Err(error) = started {
        _ = events.unbounded_send(WorkerEvent::Failed(format!(
            "The render thread did not start: {error}"
        )));
    }
    (Link::Thread(commands), outbox)
}

fn run(factory: Factory, inbox: &Receiver<Command>, events: &UnboundedSender<WorkerEvent>) {
    let gpu = match super::device::shared() {
        Ok(gpu) => gpu,
        Err(reason) => {
            _ = events.unbounded_send(WorkerEvent::Failed(reason));
            return;
        }
    };
    let renderer = factory(&gpu.context);
    let mut worker = Worker::new(gpu.context.clone(), renderer);
    _ = events.unbounded_send(WorkerEvent::Started(GpuStatus::Ready {
        adapter: gpu.adapter.clone().into(),
        zero_copy: worker.zero_copy(),
    }));
    while let Some(batch) = next_batch(inbox, worker.waiting()) {
        if let Some(event) = worker.apply(batch)
            && events.unbounded_send(event).is_err()
        {
            return;
        }
    }
}

/// Every command waiting, after blocking for the first; a frame waiting for
/// a busy buffer is retried after a short pause rather than blocking; `None`
/// once the view is gone.
fn next_batch(inbox: &Receiver<Command>, waiting: bool) -> Option<Vec<Command>> {
    let first = if waiting {
        match inbox.recv_timeout(RETRY_INTERVAL) {
            Ok(command) => command,
            Err(RecvTimeoutError::Timeout) => return Some(Vec::new()),
            Err(RecvTimeoutError::Disconnected) => return None,
        }
    } else {
        inbox.recv().ok()?
    };
    let mut batch = vec![first];
    loop {
        match inbox.try_recv() {
            Ok(command) => batch.push(command),
            Err(TryRecvError::Empty) => return Some(batch),
            Err(TryRecvError::Disconnected) => return None,
        }
    }
}

/// Where a frame goes after the renderer drew it.
enum Output {
    #[cfg(target_os = "macos")]
    Surfaces(super::surface::SurfaceRing),
    Readback(Readback),
}

/// Reserves a buffer for the next frame. The renderer runs only once this
/// returns `true`, so a busy ring never renders the same frame twice.
fn reserve(output: &mut Output, gpu: &GpuContext, size: DeviceSize) -> Result<bool, String> {
    #[cfg(not(target_os = "macos"))]
    let _ = (gpu, size);
    match output {
        #[cfg(target_os = "macos")]
        Output::Surfaces(ring) => Ok(ring.reserve(gpu, size)?.is_some()),
        Output::Readback(_) => Ok(true),
    }
}

/// Publishes the frame the renderer just drew.
fn present(output: &mut Output, gpu: &GpuContext, target: &Offscreen) -> Result<Presented, String> {
    match output {
        #[cfg(target_os = "macos")]
        Output::Surfaces(ring) => Ok(Presented::Surface(ring.present(gpu, target)?)),
        Output::Readback(readback) => Ok(Presented::Image(readback.read(gpu, target)?)),
    }
}

struct Worker {
    gpu: GpuContext,
    renderer: Box<dyn AnyRenderer>,
    output: Output,
    offscreen: Option<Offscreen>,
    /// A request waiting for a free surface buffer.
    pending: Option<FrameRequest>,
    started: Instant,
    last_frame: Option<Instant>,
    frames: u64,
}

impl Worker {
    fn new(gpu: GpuContext, renderer: Box<dyn AnyRenderer>) -> Self {
        let output = output(&gpu);
        Self {
            gpu,
            renderer,
            output,
            offscreen: None,
            pending: None,
            started: Instant::now(),
            last_frame: None,
            frames: 0,
        }
    }

    fn zero_copy(&self) -> bool {
        !matches!(self.output, Output::Readback(_))
    }

    /// A frame was rendered but its output was busy: retry it.
    fn waiting(&self) -> bool {
        self.pending.is_some()
    }

    /// Applies a batch of commands; renders the newest request, if any.
    fn apply(&mut self, batch: Vec<Command>) -> Option<WorkerEvent> {
        for command in batch {
            match command {
                Command::Scene(scene) => {
                    if !self.renderer.update(scene) {
                        subspace_core::log::Logger::new(super::LOG_TARGET)
                            .warn("a scene of the wrong type was dropped");
                    }
                }
                Command::Render(request) => self.pending = Some(request),
                Command::Painted(slot) => self.painted(slot),
            }
        }
        let request = self.pending.take()?;
        match self.render(request) {
            Ok(Some(done)) => Some(WorkerEvent::Frame(done)),
            Ok(None) => {
                self.pending = Some(request);
                None
            }
            Err(reason) => Some(WorkerEvent::Failed(reason)),
        }
    }

    #[cfg(target_os = "macos")]
    fn painted(&mut self, slot: usize) {
        if let Output::Surfaces(ring) = &mut self.output {
            ring.painted(slot);
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn painted(&mut self, _slot: usize) {}

    /// One frame, or `None` while every surface buffer is busy.
    fn render(&mut self, request: FrameRequest) -> Result<Option<FrameDone>, String> {
        let began = Instant::now();
        let size = target_size(request.size, self.zero_copy());
        if !reserve(&mut self.output, &self.gpu, size)? {
            return Ok(None);
        }
        if self
            .offscreen
            .as_ref()
            .is_none_or(|target| target.size != size)
        {
            self.offscreen = Some(Offscreen::new(&self.gpu, size));
            self.renderer.resize(&self.gpu, size);
        }
        let Some(target) = self.offscreen.as_ref() else {
            return Ok(None);
        };
        let input = self.input(request, size, began);
        let outcome = self.renderer.render(&self.gpu, &input, &target.view);
        let presented = present(&mut self.output, &self.gpu, target)?;
        self.frames += 1;
        self.last_frame = Some(began);
        Ok(Some(FrameDone {
            presented,
            animating: outcome == FrameOutcome::Animating,
            elapsed: began.elapsed(),
        }))
    }

    fn input(&self, request: FrameRequest, size: DeviceSize, now: Instant) -> FrameInput {
        FrameInput {
            size,
            scale_factor: request.scale_factor,
            time: now - self.started,
            delta: self.last_frame.map(|last| now - last).unwrap_or_default(),
            index: self.frames,
            reduce_motion: request.reduce_motion,
        }
    }
}

/// The size a target has: even on the surface path, as `420f` halves both
/// sides for its chroma plane.
pub(crate) fn target_size(size: DeviceSize, even: bool) -> DeviceSize {
    let side = |value: u32| {
        let value = value.max(1);
        if even {
            value.next_multiple_of(2)
        } else {
            value
        }
    };
    DeviceSize::new(side(size.width), side(size.height))
}

#[cfg(target_os = "macos")]
fn output(gpu: &GpuContext) -> Output {
    match super::surface::SurfaceRing::new(gpu) {
        Ok(ring) => Output::Surfaces(ring),
        Err(reason) => {
            subspace_core::log::Logger::new(super::LOG_TARGET)
                .warn(format!("reading frames back: {reason}"));
            Output::Readback(Readback::new())
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn output(_gpu: &GpuContext) -> Output {
    Output::Readback(Readback::new())
}

#[cfg(test)]
mod tests {
    use super::target_size;
    use crate::gpu_view::DeviceSize;

    #[test]
    fn surface_targets_have_even_sides_and_none_is_empty() {
        assert_eq!(
            target_size(DeviceSize::new(301, 200), true),
            DeviceSize::new(302, 200)
        );
        assert_eq!(
            target_size(DeviceSize::new(301, 0), false),
            DeviceSize::new(301, 1)
        );
        assert_eq!(
            target_size(DeviceSize::new(0, 0), true),
            DeviceSize::new(2, 2)
        );
    }
}

#[cfg(all(test, target_os = "macos"))]
mod backpressure_tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::super::{DeviceSize, FrameInput, FrameOutcome, GpuContext, GpuRenderer};
    use super::{Command, FrameRequest, Output, Worker, WorkerEvent};

    /// Counts the frames the renderer draws.
    // qual:test_helper - the backpressure regression reads the count.
    struct Counting {
        renders: Arc<AtomicUsize>,
    }

    impl GpuRenderer for Counting {
        type Scene = ();

        fn new(_: &GpuContext) -> Self {
            Self {
                renders: Arc::new(AtomicUsize::new(0)),
            }
        }

        fn resize(&mut self, _: &GpuContext, _: DeviceSize) {}

        fn update(&mut self, _: ()) {}

        fn render(
            &mut self,
            _: &GpuContext,
            _: &FrameInput,
            _: &wgpu::TextureView,
        ) -> FrameOutcome {
            self.renders.fetch_add(1, Ordering::SeqCst);
            FrameOutcome::Idle
        }
    }

    #[test]
    fn backpressure_does_not_render_the_same_frame_twice() {
        let gpu = match super::super::device::shared() {
            Ok(gpu) => gpu,
            Err(reason) => {
                eprintln!("skipped: {reason}");
                assert!(super::super::device::shared().is_err());
                return;
            }
        };
        let renders = Arc::new(AtomicUsize::new(0));
        let mut worker = Worker::new(
            gpu.context.clone(),
            Box::new(Counting {
                renders: renders.clone(),
            }),
        );
        let surfaces = match &mut worker.output {
            Output::Surfaces(ring) => (0..3).map(|index| ring.surface(index)).collect::<Vec<_>>(),
            Output::Readback(_) => panic!("expected the IOSurface ring"),
        };
        for surface in &surfaces {
            surface.increment_use_count();
        }
        let request = FrameRequest {
            size: DeviceSize::new(2, 2),
            scale_factor: 1.,
            reduce_motion: false,
        };
        assert!(
            worker.apply(vec![Command::Render(request)]).is_none(),
            "no frame while every slot is held"
        );
        assert_eq!(
            renders.load(Ordering::SeqCst),
            0,
            "the renderer does not run without a buffer"
        );
        surfaces[0].decrement_use_count();
        assert!(matches!(
            worker.apply(Vec::new()),
            Some(WorkerEvent::Frame(_))
        ));
        assert_eq!(
            renders.load(Ordering::SeqCst),
            1,
            "the completed frame is rendered once"
        );
        for surface in &surfaces[1..] {
            surface.decrement_use_count();
        }
    }
}
