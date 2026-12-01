//! GPU checks of the readback and surface paths. They skip on a machine
//! without a graphics adapter.

use std::sync::Arc;
use std::time::Duration;

use gpui_kit::RenderImage;

use super::readback::Offscreen;
use super::{DeviceSize, FrameInput, FrameOutcome, GpuContext, GpuRenderer};

/// Clears to the colour of its scene.
struct Solid {
    colour: wgpu::Color,
}

impl GpuRenderer for Solid {
    type Scene = wgpu::Color;

    fn new(_: &GpuContext) -> Self {
        Self {
            colour: wgpu::Color::BLACK,
        }
    }

    fn resize(&mut self, _: &GpuContext, _: DeviceSize) {}

    fn update(&mut self, scene: wgpu::Color) {
        self.colour = scene;
    }

    fn render(
        &mut self,
        gpu: &GpuContext,
        _: &FrameInput,
        target: &wgpu::TextureView,
    ) -> FrameOutcome {
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        drop(encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(self.colour),
                    store: wgpu::StoreOp::Store,
                },
            })],
            ..wgpu::RenderPassDescriptor::default()
        }));
        gpu.queue.submit([encoder.finish()]);
        FrameOutcome::Idle
    }
}

fn gpu() -> Option<GpuContext> {
    match super::device::shared() {
        Ok(gpu) => Some(gpu.context.clone()),
        Err(reason) => {
            eprintln!("skipped: {reason}");
            assert!(super::device::shared().is_err());
            None
        }
    }
}

/// Mid grey in linear light, which sRGB encodes as 188.
const GREY: wgpu::Color = wgpu::Color {
    r: 0.5,
    g: 0.5,
    b: 0.5,
    a: 1.,
};
const GREY_ENCODED: u8 = 188;
/// Pure red, in linear light.
const RED: wgpu::Color = wgpu::Color {
    r: 1.,
    g: 0.,
    b: 0.,
    a: 1.,
};

/// An offscreen target of `size`, cleared to `colour` by [`Solid`].
fn solid_target(
    gpu: &GpuContext,
    size: DeviceSize,
    colour: wgpu::Color,
    scale_factor: f32,
) -> Offscreen {
    let target = Offscreen::new(gpu, size);
    let mut solid = Solid { colour };
    let input = FrameInput {
        size,
        scale_factor,
        time: Duration::ZERO,
        delta: Duration::ZERO,
        index: 0,
        reduce_motion: false,
    };
    solid.render(gpu, &input, &target.view);
    target
}

fn readback_of(
    size: DeviceSize,
    colour: wgpu::Color,
    scale_factor: f32,
) -> Option<Arc<RenderImage>> {
    let gpu = gpu()?;
    let target = solid_target(&gpu, size, colour, scale_factor);
    let image = super::readback::Readback::new()
        .read(&gpu, &target)
        .expect("readback");
    Some(image)
}

#[test]
fn the_readback_path_reads_the_rendered_pixels() {
    let Some(image) = readback_of(DeviceSize::new(70, 3), GREY, 1.) else {
        return;
    };
    let bytes = image.as_bytes(0).expect("one frame");
    assert_eq!(bytes.len(), 70 * 3 * 4);
    assert!(bytes.chunks(4).all(|pixel| {
        pixel[..3]
            .iter()
            .all(|value| value.abs_diff(GREY_ENCODED) <= 1)
            && pixel[3] == 255
    }));
}

#[test]
fn the_readback_keeps_bgra_channel_order() {
    let Some(image) = readback_of(DeviceSize::new(2, 2), RED, 1.) else {
        return;
    };
    let pixel = &image.as_bytes(0).expect("one frame")[..4];
    assert_eq!(
        pixel,
        [0, 0, 255, 255],
        "GPUI's RenderImage holds BGRA, not RGBA"
    );
}

#[cfg(target_os = "macos")]
fn published_slot(
    ring: &mut super::surface::SurfaceRing,
    gpu: &GpuContext,
    target: &Offscreen,
) -> Option<usize> {
    ring.reserve(gpu, target.size).expect("reservation")?;
    Some(ring.present(gpu, target).expect("conversion").slot())
}

#[cfg(target_os = "macos")]
#[test]
// qual:allow(complexity, unsafe) reason: "The check reads the planes of the pixel buffer the GPU wrote, which Core Video exposes only through raw base addresses."
fn the_surface_path_writes_full_range_bt601_planes() {
    use objc2_core_video::{
        CVPixelBufferGetBaseAddressOfPlane, CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags,
        CVPixelBufferUnlockBaseAddress, kCVReturnSuccess,
    };
    let Some(gpu) = gpu() else {
        return;
    };
    let target = solid_target(&gpu, DeviceSize::new(8, 4), RED, 2.);
    let mut ring = super::surface::SurfaceRing::new(&gpu).expect("IOSurface ring");
    ring.reserve(&gpu, target.size)
        .expect("reservation")
        .expect("a free buffer");
    let published = ring.present(&gpu, &target).expect("conversion");
    let buffer = published.buffer();
    // SAFETY: the buffer is locked read-only while its planes are read, and
    // each plane is at least one sample long.
    let samples = unsafe {
        assert_eq!(
            CVPixelBufferLockBaseAddress(&buffer, CVPixelBufferLockFlags::ReadOnly),
            kCVReturnSuccess,
            "lock pixel buffer for reading"
        );
        let luma = CVPixelBufferGetBaseAddressOfPlane(&buffer, 0).cast::<u8>();
        let chroma = CVPixelBufferGetBaseAddressOfPlane(&buffer, 1).cast::<u8>();
        let samples =
            (!luma.is_null() && !chroma.is_null()).then(|| (*luma, *chroma, *chroma.add(1)));
        assert_eq!(
            CVPixelBufferUnlockBaseAddress(&buffer, CVPixelBufferLockFlags::ReadOnly),
            kCVReturnSuccess,
            "unlock pixel buffer"
        );
        samples
    };
    let (y, cb, cr) = samples.expect("both pixel planes have a base address");
    // Pure red: Y = 0.299, Cb = 0.5 - 0.168736, Cr = 1.0, in 8 bits.
    assert!(y.abs_diff(76) <= 1, "luma {y}");
    assert!(cb.abs_diff(85) <= 1, "blue difference {cb}");
    assert!(cr.abs_diff(255) <= 1, "red difference {cr}");
    assert_eq!(published.slot(), 0);
}
#[cfg(target_os = "macos")]
#[test]
fn the_ring_never_writes_a_buffer_gpui_may_read() {
    let Some(gpu) = gpu() else {
        return;
    };
    let size = DeviceSize::new(4, 4);
    let target = super::readback::Offscreen::new(&gpu, size);
    let mut ring = super::surface::SurfaceRing::new(&gpu).expect("IOSurface ring");
    assert_eq!(published_slot(&mut ring, &gpu, &target), Some(0));
    ring.painted(0);
    assert_eq!(published_slot(&mut ring, &gpu, &target), Some(1));
    ring.painted(1);
    assert_eq!(published_slot(&mut ring, &gpu, &target), Some(2));
    assert_eq!(
        published_slot(&mut ring, &gpu, &target),
        None,
        "0 and 1 painted, 2 published"
    );
    ring.painted(2);
    assert_eq!(published_slot(&mut ring, &gpu, &target), Some(0));
}

#[cfg(target_os = "macos")]
#[test]
fn the_ring_skips_a_held_slot_and_uses_another() {
    let Some(gpu) = gpu() else {
        return;
    };
    let target = super::readback::Offscreen::new(&gpu, DeviceSize::new(2, 2));
    let mut ring = super::surface::SurfaceRing::new(&gpu).expect("IOSurface ring");
    let surface = ring.surface(0);
    surface.increment_use_count();
    assert_eq!(
        ring.reserve(&gpu, target.size).expect("reservation"),
        Some(1),
        "the next eligible slot is used"
    );
    surface.decrement_use_count();
}

#[cfg(target_os = "macos")]
#[test]
fn the_ring_waits_when_every_slot_is_held() {
    let Some(gpu) = gpu() else {
        return;
    };
    let target = super::readback::Offscreen::new(&gpu, DeviceSize::new(2, 2));
    let mut ring = super::surface::SurfaceRing::new(&gpu).expect("IOSurface ring");
    let surfaces = (0..3).map(|index| ring.surface(index)).collect::<Vec<_>>();
    for surface in &surfaces {
        surface.increment_use_count();
    }
    assert_eq!(
        ring.reserve(&gpu, target.size).expect("reservation"),
        None,
        "no held buffer is written"
    );
    surfaces[0].decrement_use_count();
    assert_eq!(
        ring.reserve(&gpu, target.size).expect("reservation"),
        Some(0),
        "the retry uses the released buffer"
    );
    assert_eq!(ring.present(&gpu, &target).expect("conversion").slot(), 0);
    for surface in &surfaces[1..] {
        surface.decrement_use_count();
    }
}
