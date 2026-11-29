//! The process's one wgpu device for every `GpuView`, opened on first use.

use std::sync::{Arc, OnceLock};

use super::GpuContext;

/// The shared device, or why there is none.
pub(crate) struct Gpu {
    pub(crate) context: GpuContext,
    pub(crate) adapter: String,
}

static GPU: OnceLock<Result<Arc<Gpu>, String>> = OnceLock::new();

/// Opens the device the first time; later calls share it, or its error.
pub(crate) fn shared() -> Result<Arc<Gpu>, String> {
    GPU.get_or_init(open).clone()
}

fn open() -> Result<Arc<Gpu>, String> {
    let mut descriptor = wgpu::InstanceDescriptor::new_without_display_handle();
    descriptor.backends = wgpu::Backends::PRIMARY;
    let instance = wgpu::Instance::new(descriptor);
    // The integrated GPU where there are two: a view must not wake a
    // discrete one.
    let adapter =
        futures::executor::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::LowPower,
            ..wgpu::RequestAdapterOptions::default()
        }))
        .map_err(|error| format!("No graphics adapter: {error}"))?;
    let limits = wgpu::Limits::downlevel_defaults().using_resolution(adapter.limits());
    let (device, queue) =
        futures::executor::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("gpu_view"),
            required_limits: limits,
            ..wgpu::DeviceDescriptor::default()
        }))
        .map_err(|error| format!("The graphics device did not open: {error}"))?;
    device.on_uncaptured_error(Arc::new(|error| {
        subspace_core::log::Logger::new(super::LOG_TARGET).error(format!("wgpu: {error}"));
    }));
    let info = adapter.get_info();
    Ok(Arc::new(Gpu {
        context: GpuContext::new(device, queue),
        adapter: format!("{} ({:?})", info.name, info.backend),
    }))
}
