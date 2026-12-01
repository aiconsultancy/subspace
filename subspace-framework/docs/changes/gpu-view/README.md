# GPU content in a Space

## Intent

A Space should be able to draw its content with its own wgpu renderer, such
as a 3D view, without drawing every frame and without a copy of each frame
on macOS.

## Spec

- `gpu_view::GpuView`, behind the facade's `gpu-view` feature, draws a
  `GpuRenderer` in a Space's content. It renders on a thread of its own, only
  on demand, and never while hidden.
- On macOS it draws without a copy: three IOSurface-backed `420f` pixel
  buffers take turns, painted with `Window::paint_surface`. A frame is
  rendered only after a free buffer is reserved; a held buffer is retried
  without drawing the frame again. Elsewhere it reads each frame back.
- `GpuContext` gives a renderer the device, queue and target format.
- Scroll reaches the owner only when it opts in, so the parent still
  scrolls by default. The view is a tab stop, and releasing it takes its
  images out of GPUI's atlas.
- The Component gallery shows a lit cube. The gallery enables the feature,
  so only a build with the gallery links wgpu; release builds without it do
  not.
- The design guide gains a section on GPU content.

## Delivery

View tests use a probe in place of the render thread. GPU tests of the
readback and surface paths skip on a machine without a graphics adapter.

## Tasks

- [x] `GpuView`, the render thread, the macOS surface ring and readback.
- [x] Component gallery cube, catalogue and design guide.
- [x] `mise run audit`: no advisory for wgpu 30 or glam in the Framework,
      nor for wgpu 29 and 30 in the desktop.
