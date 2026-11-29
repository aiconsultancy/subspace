//! The offscreen target every renderer draws into, and the copy path:
//! the frame read back and painted as a GPUI image.

use std::sync::Arc;

use gpui_kit::RenderImage;

use super::{DeviceSize, GpuContext};

/// The sRGB texture a renderer draws into, with a plain (non-sRGB) view of
/// the same bytes for the conversion pass, which needs the encoded values.
pub(crate) struct Offscreen {
    pub(crate) texture: wgpu::Texture,
    pub(crate) view: wgpu::TextureView,
    #[cfg(target_os = "macos")]
    pub(crate) encoded: wgpu::TextureView,
    pub(crate) size: DeviceSize,
}

impl Offscreen {
    pub(crate) fn new(gpu: &GpuContext, size: DeviceSize) -> Self {
        let encoded_format = gpu.format.remove_srgb_suffix();
        let texture = gpu.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("gpu_view target"),
            size: extent(size),
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: gpu.format,
            usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[encoded_format],
        });
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        #[cfg(target_os = "macos")]
        let encoded = texture.create_view(&wgpu::TextureViewDescriptor {
            format: Some(encoded_format),
            ..wgpu::TextureViewDescriptor::default()
        });
        Self {
            texture,
            view,
            #[cfg(target_os = "macos")]
            encoded,
            size,
        }
    }
}

pub(crate) fn extent(size: DeviceSize) -> wgpu::Extent3d {
    wgpu::Extent3d {
        width: size.width.max(1),
        height: size.height.max(1),
        depth_or_array_layers: 1,
    }
}

/// Reads frames back into memory.
pub(crate) struct Readback {
    buffer: Option<(wgpu::Buffer, DeviceSize)>,
}

impl Readback {
    pub(crate) fn new() -> Self {
        Self { buffer: None }
    }

    /// Copies `target` into memory, waiting for the GPU, as a BGRA image.
    pub(crate) fn read(
        &mut self,
        gpu: &GpuContext,
        target: &Offscreen,
    ) -> Result<Arc<RenderImage>, String> {
        let size = target.size;
        let padded = padded_row_bytes(size.width);
        let buffer = self.buffer_for(gpu, size, padded);
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("gpu_view readback"),
            });
        encoder.copy_texture_to_buffer(
            target.texture.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded),
                    rows_per_image: Some(size.height),
                },
            },
            extent(size),
        );
        gpu.queue.submit([encoder.finish()]);
        let bytes = map_and_copy(gpu, &buffer)?;
        let pixels = unpad_rows(&bytes, size, padded);
        image(size, pixels)
    }

    fn buffer_for(&mut self, gpu: &GpuContext, size: DeviceSize, padded: u32) -> wgpu::Buffer {
        if let Some((buffer, buffer_size)) = &self.buffer
            && *buffer_size == size
        {
            return buffer.clone();
        }
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("gpu_view readback"),
            size: u64::from(padded) * u64::from(size.height.max(1)),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        self.buffer = Some((buffer.clone(), size));
        buffer
    }
}

fn map_and_copy(gpu: &GpuContext, buffer: &wgpu::Buffer) -> Result<Vec<u8>, String> {
    let slice = buffer.slice(..);
    let (sender, receiver) = std::sync::mpsc::channel();
    slice.map_async(wgpu::MapMode::Read, move |result| {
        let _ = sender.send(result);
    });
    gpu.device
        .poll(wgpu::PollType::wait_indefinitely())
        .map_err(|error| format!("The GPU did not finish the frame: {error}"))?;
    receiver
        .recv()
        .map_err(|_| "The frame was not read back".to_owned())?
        .map_err(|error| format!("The frame was not read back: {error}"))?;
    let bytes = slice
        .get_mapped_range()
        .map_err(|error| format!("The frame was not read back: {error}"))?
        .to_vec();
    buffer.unmap();
    Ok(bytes)
}

/// Wraps BGRA bytes in GPUI's image container. `RenderImage` holds BGRA
/// bytes although the `image` crate's buffer type is `RgbaImage`, so the
/// copy is passed through unchanged.
fn image(size: DeviceSize, pixels: Vec<u8>) -> Result<Arc<RenderImage>, String> {
    let buffer = image::RgbaImage::from_raw(size.width, size.height, pixels)
        .ok_or_else(|| "The frame has the wrong size".to_owned())?;
    Ok(Arc::new(RenderImage::new(vec![image::Frame::new(buffer)])))
}

/// The bytes of one BGRA pixel.
const BYTES_PER_PIXEL: u32 = 4;
/// The alpha byte's place in a BGRA pixel.
const ALPHA_BYTE: usize = 3;

/// Bytes per row of a copy of `width` BGRA pixels, padded as wgpu requires.
pub(crate) fn padded_row_bytes(width: u32) -> u32 {
    let unpadded = width.max(1) * BYTES_PER_PIXEL;
    unpadded.div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT) * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT
}

/// The rows of a padded copy, packed, with every pixel opaque: GPUI draws
/// the image with straight alpha and the frame is shown opaque.
pub(crate) fn unpad_rows(bytes: &[u8], size: DeviceSize, padded: u32) -> Vec<u8> {
    let row = size.width as usize * BYTES_PER_PIXEL as usize;
    let mut pixels = Vec::with_capacity(row * size.height as usize);
    for line in bytes.chunks(padded as usize).take(size.height as usize) {
        pixels.extend_from_slice(&line[..row.min(line.len())]);
    }
    for alpha in pixels
        .iter_mut()
        .skip(ALPHA_BYTE)
        .step_by(BYTES_PER_PIXEL as usize)
    {
        *alpha = u8::MAX;
    }
    pixels
}

/// The image on show and those it replaced, which leave GPUI's atlas at the
/// next paint.
pub(crate) struct ImageSlot {
    current: Arc<RenderImage>,
    retired: Vec<Arc<RenderImage>>,
}

impl ImageSlot {
    pub(crate) fn new(image: Arc<RenderImage>) -> Self {
        Self {
            current: image,
            retired: Vec::new(),
        }
    }

    pub(crate) fn replace(&mut self, image: Arc<RenderImage>) {
        let old = std::mem::replace(&mut self.current, image);
        self.retired.push(old);
    }

    pub(crate) fn current(&self) -> &Arc<RenderImage> {
        &self.current
    }

    /// Every image the slot still holds in GPUI's atlas.
    pub(crate) fn all_images(&mut self) -> Vec<Arc<RenderImage>> {
        let mut images = std::mem::take(&mut self.retired);
        images.push(self.current.clone());
        images
    }

    pub(crate) fn take_retired(&mut self) -> Vec<Arc<RenderImage>> {
        std::mem::take(&mut self.retired)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use gpui_kit::RenderImage;

    use super::{ImageSlot, image, padded_row_bytes, unpad_rows};
    use crate::gpu_view::DeviceSize;

    fn solid(width: u32, height: u32, byte: u8) -> Arc<RenderImage> {
        let pixels = vec![byte; (width * height * 4) as usize];
        let buffer = image::RgbaImage::from_raw(width, height, pixels).expect("fixture size");
        Arc::new(RenderImage::new(vec![image::Frame::new(buffer)]))
    }

    #[test]
    fn rows_are_padded_to_the_copy_alignment() {
        assert_eq!(padded_row_bytes(1), 256);
        assert_eq!(padded_row_bytes(64), 256);
        assert_eq!(padded_row_bytes(65), 512);
        assert_eq!(padded_row_bytes(0), 256);
    }

    #[test]
    fn unpadding_packs_rows_and_makes_pixels_opaque() {
        let size = DeviceSize::new(2, 2);
        let padded = 256;
        let mut bytes = vec![0xEE; padded as usize * 2];
        bytes[..8].copy_from_slice(&[1, 2, 3, 0, 4, 5, 6, 7]);
        bytes[256..264].copy_from_slice(&[8, 9, 10, 11, 12, 13, 14, 15]);
        let pixels = unpad_rows(&bytes, size, padded);
        assert_eq!(
            pixels,
            vec![1, 2, 3, 255, 4, 5, 6, 255, 8, 9, 10, 255, 12, 13, 14, 255]
        );
    }

    #[test]
    fn the_image_keeps_bgra_bytes_unchanged() {
        let bgra = vec![10, 20, 30, 255];
        let image = image(DeviceSize::new(1, 1), bgra.clone()).expect("one pixel");
        assert_eq!(image.as_bytes(0), Some(bgra.as_slice()));
    }

    #[test]
    fn a_new_image_retires_the_one_it_replaces_once() {
        let first = solid(2, 2, 1);
        let second = solid(2, 2, 2);
        let mut slot = ImageSlot::new(first.clone());
        assert!(slot.take_retired().is_empty());
        slot.replace(second.clone());
        assert!(Arc::ptr_eq(slot.current(), &second));
        let retired = slot.take_retired();
        assert_eq!(retired.len(), 1);
        assert!(Arc::ptr_eq(&retired[0], &first));
        assert!(slot.take_retired().is_empty());
    }

    #[test]
    fn all_images_collects_the_current_and_retired_images() {
        let first = solid(2, 2, 1);
        let second = solid(2, 2, 2);
        let mut slot = ImageSlot::new(first.clone());
        slot.replace(second.clone());
        let images = slot.all_images();
        assert_eq!(images.len(), 2);
        assert!(images.iter().any(|image| Arc::ptr_eq(image, &first)));
        assert!(images.iter().any(|image| Arc::ptr_eq(image, &second)));
        assert!(slot.take_retired().is_empty());
        assert!(Arc::ptr_eq(slot.current(), &second));
    }
}
