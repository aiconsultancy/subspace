//! Metal textures over a pixel buffer's IOSurface planes, wrapped for wgpu.

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_io_surface::IOSurfaceRef;
use objc2_metal::{
    MTLDevice, MTLPixelFormat, MTLStorageMode, MTLTexture, MTLTextureDescriptor, MTLTextureType,
    MTLTextureUsage,
};

use super::super::readback::extent;
use super::super::{DeviceSize, GpuContext};

#[derive(Clone, Copy)]
pub(super) enum Plane {
    Luma,
    Chroma,
}

impl Plane {
    fn formats(self) -> (MTLPixelFormat, wgpu::TextureFormat) {
        match self {
            Self::Luma => (MTLPixelFormat::R8Unorm, wgpu::TextureFormat::R8Unorm),
            Self::Chroma => (MTLPixelFormat::RG8Unorm, wgpu::TextureFormat::Rg8Unorm),
        }
    }
}

/// A wgpu render target over one plane of `surface`.
// qual:allow(complexity, unsafe) reason: "wgpu has no safe constructor for a texture over an IOSurface plane; the block wraps one Metal texture made on this device, as the SAFETY comment states."
pub(super) fn plane_texture(
    gpu: &GpuContext,
    surface: &IOSurfaceRef,
    plane: usize,
    size: DeviceSize,
    kind: Plane,
) -> Result<wgpu::Texture, String> {
    let (metal_format, format) = kind.formats();
    let raw = metal_plane(gpu, surface, plane, size, metal_format)?;
    // SAFETY: `raw` was made on this device's Metal device with this
    // format, size and usage, one level and one layer; Metal clears an
    // IOSurface plane texture to defined memory.
    let texture = unsafe {
        let hal = wgpu::hal::metal::Device::texture_from_raw(
            raw,
            format,
            MTLTextureType::Type2D,
            1,
            1,
            wgpu::hal::CopyExtent {
                width: size.width,
                height: size.height,
                depth: 1,
            },
            None,
        );
        gpu.device.create_texture_from_hal::<wgpu::hal::api::Metal>(
            hal,
            &wgpu::TextureDescriptor {
                label: Some("gpu_view surface plane"),
                size: extent(size),
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            },
            wgpu::TextureUses::UNINITIALIZED,
        )
    };
    Ok(texture)
}

// qual:allow(complexity, unsafe) reason: "Reaching the Metal device behind wgpu and making a texture over an IOSurface plane are Objective-C calls with no safe wrapper; the SAFETY comment states why they hold."
fn metal_plane(
    gpu: &GpuContext,
    surface: &IOSurfaceRef,
    plane: usize,
    size: DeviceSize,
    format: MTLPixelFormat,
) -> Result<Retained<ProtocolObject<dyn MTLTexture>>, String> {
    // SAFETY: the device was opened with the Metal backend on macOS; the
    // descriptor matches the plane's size and format.
    unsafe {
        let hal = gpu
            .device
            .as_hal::<wgpu::hal::api::Metal>()
            .ok_or_else(|| "The device is not a Metal device".to_owned())?;
        let descriptor =
            MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
                format,
                size.width as usize,
                size.height as usize,
                false,
            );
        descriptor.setUsage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
        descriptor.setStorageMode(MTLStorageMode::Shared);
        hal.raw_device()
            .newTextureWithDescriptor_iosurface_plane(&descriptor, surface, plane)
            .ok_or_else(|| format!("Metal made no texture for IOSurface plane {plane}"))
    }
}
