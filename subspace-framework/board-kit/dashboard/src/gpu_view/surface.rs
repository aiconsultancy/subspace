//! macOS: frames drawn without a copy. Three IOSurface-backed `420f` pixel
//! buffers take turns; the GPU converts each frame into one of them and the
//! view paints it with `Window::paint_surface`. A buffer is converted only
//! while no IOSurface user holds it; the view gets a Core Video wrapper over
//! the ring's surface, so the wrapper's use count is the ring's signal.

use std::ptr::NonNull;

use objc2_core_foundation::{CFBoolean, CFDictionary, CFRetained, CFString, CFType};
use objc2_core_video::{
    CVPixelBuffer, CVPixelBufferCreate, CVPixelBufferCreateWithIOSurface,
    CVPixelBufferGetIOSurface, kCVPixelBufferIOSurfacePropertiesKey,
    kCVPixelBufferMetalCompatibilityKey, kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
    kCVReturnSuccess,
};
use objc2_io_surface::IOSurfaceRef;

use super::readback::Offscreen;
use super::schedule::free_slots;
use super::{DeviceSize, GpuContext};

mod convert;
mod metal;
use convert::Convert;
use metal::{Plane, plane_texture};

/// Buffers in the ring: one being written, one on show, one GPUI may still
/// be reading.
const SLOTS: usize = 3;

/// A pixel buffer handed to the UI thread.
pub(crate) struct Published {
    slot: usize,
    buffer: SharedBuffer,
}

impl Published {
    pub(crate) fn slot(&self) -> usize {
        self.slot
    }

    pub(crate) fn buffer(&self) -> CFRetained<CVPixelBuffer> {
        self.buffer.0.clone()
    }
}

/// A Core Video pixel buffer passed between threads.
struct SharedBuffer(CFRetained<CVPixelBuffer>);

// SAFETY: a CVPixelBuffer is a reference-counted Core Foundation object;
// retaining and releasing it is thread-safe. The render thread writes its
// IOSurface only through Metal, and only while the surface is neither the
// newest published nor one of the last two painted, and no wrapper holds it.
unsafe impl Send for SharedBuffer {}

/// One buffer of the ring and the GPU textures over its two planes.
struct Slot {
    surface: CFRetained<IOSurfaceRef>,
    luma: wgpu::TextureView,
    chroma: wgpu::TextureView,
}

/// The ring and the conversion passes.
pub(crate) struct SurfaceRing {
    slots: Vec<Slot>,
    size: DeviceSize,
    published: Option<usize>,
    painted: [Option<usize>; 2],
    /// The buffer the next frame is written into.
    reserved: Option<usize>,
    convert: Convert,
}

impl SurfaceRing {
    /// The conversion passes, after a test buffer proves IOSurfaces work.
    pub(crate) fn new(gpu: &GpuContext) -> Result<Self, String> {
        let probe = DeviceSize::new(2, 2);
        let slots = make_slots(gpu, probe)?;
        Ok(Self {
            slots,
            size: probe,
            published: None,
            painted: [None, None],
            reserved: None,
            convert: Convert::new(gpu),
        })
    }

    /// GPUI painted `slot`: it may read it, and the one painted before.
    pub(crate) fn painted(&mut self, slot: usize) {
        if self.painted[0] != Some(slot) {
            self.painted = [Some(slot), self.painted[0]];
        }
    }

    /// Reserves a free buffer the compositor cannot be reading, checking
    /// every eligible slot; `None` while all are busy or still held by an
    /// IOSurface user. A frame is rendered only after a buffer is reserved.
    pub(crate) fn reserve(
        &mut self,
        gpu: &GpuContext,
        size: DeviceSize,
    ) -> Result<Option<usize>, String> {
        if self.size != size {
            // GPUI keeps its own references to the old buffers.
            self.slots = make_slots(gpu, size)?;
            self.size = size;
            self.published = None;
            self.painted = [None, None];
            self.reserved = None;
        }
        if self.reserved.is_none() {
            self.reserved = free_slots(SLOTS, self.published, self.painted)
                .find(|&index| !self.slots[index].surface.is_in_use());
        }
        Ok(self.reserved)
    }

    /// Converts `target` into the reserved buffer and waits for the GPU.
    pub(crate) fn present(
        &mut self,
        gpu: &GpuContext,
        target: &Offscreen,
    ) -> Result<Published, String> {
        let Some(index) = self.reserved.take() else {
            return Err("The frame had no reserved buffer".to_owned());
        };
        let slot = &self.slots[index];
        self.convert.run(gpu, target, slot)?;
        let buffer = wrap_surface(&slot.surface)?;
        self.published = Some(index);
        Ok(Published {
            slot: index,
            buffer: SharedBuffer(buffer),
        })
    }

    /// A slot's IOSurface, so a test can make it look held by a user.
    #[cfg(test)]
    pub(crate) fn surface(&self, index: usize) -> CFRetained<IOSurfaceRef> {
        self.slots[index].surface.clone()
    }
}

fn make_slots(gpu: &GpuContext, size: DeviceSize) -> Result<Vec<Slot>, String> {
    (0..SLOTS).map(|_| make_slot(gpu, size)).collect()
}

fn make_slot(gpu: &GpuContext, size: DeviceSize) -> Result<Slot, String> {
    let buffer = pixel_buffer(size)?;
    let surface = CVPixelBufferGetIOSurface(Some(&buffer))
        .ok_or_else(|| "The pixel buffer has no IOSurface".to_owned())?;
    let half = DeviceSize::new(size.width / 2, size.height / 2);
    let luma = plane_texture(gpu, &surface, 0, size, Plane::Luma)?;
    let chroma = plane_texture(gpu, &surface, 1, half, Plane::Chroma)?;
    // The slot keeps the surface, not the buffer: a live `CVPixelBuffer`
    // holds the surface's use count, which is how the ring tells whether
    // GPUI still holds a frame.
    Ok(Slot {
        surface,
        luma: luma.create_view(&wgpu::TextureViewDescriptor::default()),
        chroma: chroma.create_view(&wgpu::TextureViewDescriptor::default()),
    })
}

/// Wraps a ring surface for GPUI. The wrapper lives only while the frame is
/// published or GPUI's scene still refers to it, so its use count tracks
/// the holders of the surface.
fn wrap_surface(surface: &IOSurfaceRef) -> Result<CFRetained<CVPixelBuffer>, String> {
    let mut out: *mut CVPixelBuffer = std::ptr::null_mut();
    // SAFETY: `surface` is a valid `420f` IOSurface, and `out` is a valid
    // place for the result.
    let status =
        unsafe { CVPixelBufferCreateWithIOSurface(None, surface, None, NonNull::from(&mut out)) };
    let out = NonNull::new(out).filter(|_| status == kCVReturnSuccess);
    // SAFETY: a successful create returns a +1 retained buffer.
    out.map(|buffer| unsafe { CFRetained::from_raw(buffer) })
        .ok_or_else(|| format!("The surface was not wrapped (Core Video status {status})"))
}

/// An IOSurface-backed, Metal-compatible `420f` pixel buffer.
fn pixel_buffer(size: DeviceSize) -> Result<CFRetained<CVPixelBuffer>, String> {
    let surface_properties = CFDictionary::<CFString, CFType>::from_slices(&[], &[]);
    // SAFETY: the keys are Core Video's own constant strings.
    let keys: [&CFString; 2] = unsafe {
        [
            kCVPixelBufferIOSurfacePropertiesKey,
            kCVPixelBufferMetalCompatibilityKey,
        ]
    };
    let values: [&CFType; 2] = [surface_properties.as_ref(), CFBoolean::new(true).as_ref()];
    let attributes = CFDictionary::<CFString, CFType>::from_slices(&keys, &values);
    let mut out: *mut CVPixelBuffer = std::ptr::null_mut();
    // SAFETY: the attributes dictionary maps CFString keys to CF values as
    // Core Video expects, and `out` is a valid place for the result.
    let status = unsafe {
        CVPixelBufferCreate(
            None,
            size.width as usize,
            size.height as usize,
            kCVPixelFormatType_420YpCbCr8BiPlanarFullRange,
            Some(attributes.as_opaque()),
            NonNull::from(&mut out),
        )
    };
    let out = NonNull::new(out).filter(|_| status == kCVReturnSuccess);
    // SAFETY: a successful create returns a +1 retained buffer.
    out.map(|buffer| unsafe { CFRetained::from_raw(buffer) })
        .ok_or_else(|| format!("The pixel buffer was not made (Core Video status {status})"))
}
