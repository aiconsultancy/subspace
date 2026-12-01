//! The cube's renderer: a lit, multisampled cube that wgpu draws at the
//! orientation of its scene.

use subspace_dashboard::gpu_view::glam::{Mat4, Quat, Vec3};
use subspace_dashboard::gpu_view::{
    DeviceSize, FrameInput, FrameOutcome, GpuContext, GpuRenderer, bytemuck, wgpu,
};

/// Samples per pixel of the cube's multisampled target.
const SAMPLES: u32 = 4;
const DEPTH_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;
/// How far the camera sits from the cube's centre, along +Z.
const EYE_DISTANCE: f32 = 3.6;
/// The camera's vertical field of view, in radians.
const FIELD_OF_VIEW: f32 = 0.8;
/// The nearest and farthest depths the camera draws.
const NEAR: f32 = 0.1;
const FAR: f32 = 20.;
/// The depth a cleared depth buffer holds: the far plane.
const CLEARED_DEPTH: f32 = 1.;
/// The homogeneous coordinate of a point.
const POINT: f32 = 1.;
/// Six faces of two triangles each.
const CUBE_VERTICES: u32 = 36;

#[repr(C)]
#[derive(Debug, Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
#[bytemuck(crate = "subspace_dashboard::gpu_view::bytemuck")]
struct Uniforms {
    view_projection: [[f32; 4]; 4],
    model: [[f32; 4]; 4],
    eye: [f32; 4],
    background: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, bytemuck::Pod, bytemuck::Zeroable)]
#[bytemuck(crate = "subspace_dashboard::gpu_view::bytemuck")]
struct Vertex {
    position: [f32; 3],
    normal: [f32; 3],
    colour: [f32; 3],
}

/// Draws the cube at the orientation of its scene.
pub(crate) struct CubeRenderer {
    rotation: Quat,
    pipeline: wgpu::RenderPipeline,
    vertices: wgpu::Buffer,
    uniforms: wgpu::Buffer,
    bind_group: wgpu::BindGroup,
    targets: Option<(wgpu::TextureView, wgpu::TextureView)>,
}

impl GpuRenderer for CubeRenderer {
    type Scene = Quat;

    fn new(gpu: &GpuContext) -> Self {
        let device = &gpu.device;
        let uniforms = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("gallery cube uniforms"),
            size: std::mem::size_of::<Uniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("gallery cube"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("gallery cube"),
            layout: &layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniforms.as_entire_binding(),
            }],
        });
        let vertices = {
            use wgpu::util::DeviceExt as _;
            device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("gallery cube"),
                contents: bytemuck::cast_slice(&cube()),
                usage: wgpu::BufferUsages::VERTEX,
            })
        };
        Self {
            rotation: Quat::IDENTITY,
            pipeline: pipeline(gpu, &layout),
            vertices,
            uniforms,
            bind_group,
            targets: None,
        }
    }

    fn resize(&mut self, gpu: &GpuContext, size: DeviceSize) {
        let texture = |format| {
            gpu.device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some("gallery cube"),
                    size: wgpu::Extent3d {
                        width: size.width.max(1),
                        height: size.height.max(1),
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: SAMPLES,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                })
                .create_view(&wgpu::TextureViewDescriptor::default())
        };
        self.targets = Some((texture(gpu.format), texture(DEPTH_FORMAT)));
    }

    fn update(&mut self, scene: Quat) {
        self.rotation = scene;
    }

    fn render(
        &mut self,
        gpu: &GpuContext,
        input: &FrameInput,
        target: &wgpu::TextureView,
    ) -> FrameOutcome {
        let Some((colour, depth)) = &self.targets else {
            return FrameOutcome::Idle;
        };
        let eye = Vec3::Z * EYE_DISTANCE;
        let projection = subspace_dashboard::gpu_view::glam::camera::rh::proj::directx::perspective(
            FIELD_OF_VIEW,
            input.size.aspect(),
            NEAR,
            FAR,
        );
        let view = subspace_dashboard::gpu_view::glam::camera::rh::view::look_at_mat4(
            eye,
            Vec3::ZERO,
            Vec3::Y,
        );
        let uniforms = Uniforms {
            view_projection: (projection * view).to_cols_array_2d(),
            model: Mat4::from_quat(self.rotation).to_cols_array_2d(),
            eye: eye.extend(POINT).to_array(),
            background: Default::default(),
        };
        gpu.queue
            .write_buffer(&self.uniforms, 0, bytemuck::bytes_of(&uniforms));
        let mut encoder = gpu
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        {
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("gallery cube"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: colour,
                    depth_slice: None,
                    resolve_target: Some(target),
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(BACKGROUND),
                        store: wgpu::StoreOp::Discard,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: depth,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(CLEARED_DEPTH),
                        store: wgpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                ..wgpu::RenderPassDescriptor::default()
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &self.bind_group, &[]);
            pass.set_vertex_buffer(0, self.vertices.slice(..));
            pass.draw(0..CUBE_VERTICES, 0..1);
        }
        gpu.queue.submit([encoder.finish()]);
        FrameOutcome::Idle
    }
}

/// A dark, neutral backdrop in linear light.
const BACKGROUND: wgpu::Color = wgpu::Color {
    r: 0.012,
    g: 0.013,
    b: 0.016,
    a: 1.,
};

fn pipeline(gpu: &GpuContext, layout: &wgpu::BindGroupLayout) -> wgpu::RenderPipeline {
    let device = &gpu.device;
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("gallery cube"),
        source: wgpu::ShaderSource::Wgsl(include_str!("../cube.wgsl").into()),
    });
    let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("gallery cube"),
        bind_group_layouts: &[Some(layout)],
        immediate_size: 0,
    });
    const ATTRIBUTES: [wgpu::VertexAttribute; 3] =
        wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3, 2 => Float32x3];
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("gallery cube"),
        layout: Some(&pipeline_layout),
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some("vertex"),
            compilation_options: Default::default(),
            buffers: &[Some(wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<Vertex>() as u64,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: &ATTRIBUTES,
            })],
        },
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some("fragment"),
            compilation_options: Default::default(),
            targets: &[Some(gpu.format.into())],
        }),
        primitive: wgpu::PrimitiveState {
            cull_mode: Some(wgpu::Face::Back),
            ..wgpu::PrimitiveState::default()
        },
        depth_stencil: Some(wgpu::DepthStencilState {
            format: DEPTH_FORMAT,
            depth_write_enabled: Some(true),
            depth_compare: Some(wgpu::CompareFunction::Less),
            stencil: wgpu::StencilState::default(),
            bias: wgpu::DepthBiasState::default(),
        }),
        multisample: wgpu::MultisampleState {
            count: SAMPLES,
            ..wgpu::MultisampleState::default()
        },
        multiview_mask: None,
        cache: None,
    })
}

/// A unit cube with one colour per face, wound counter-clockwise outwards.
fn cube() -> Vec<Vertex> {
    const FACES: [([f32; 3], [f32; 3], [f32; 3], [f32; 3]); 6] = [
        ([1., 0., 0.], [0., 1., 0.], [0., 0., 1.], [0.85, 0.32, 0.18]),
        (
            [-1., 0., 0.],
            [0., 0., 1.],
            [0., 1., 0.],
            [0.16, 0.45, 0.85],
        ),
        ([0., 1., 0.], [0., 0., 1.], [1., 0., 0.], [0.9, 0.72, 0.2]),
        ([0., -1., 0.], [1., 0., 0.], [0., 0., 1.], [0.3, 0.3, 0.34]),
        ([0., 0., 1.], [1., 0., 0.], [0., 1., 0.], [0.22, 0.7, 0.4]),
        ([0., 0., -1.], [0., 1., 0.], [1., 0., 0.], [0.62, 0.3, 0.78]),
    ];
    FACES
        .iter()
        .flat_map(|(normal, u, v, colour)| {
            let (n, u, v) = (Vec3::from(*normal), Vec3::from(*u), Vec3::from(*v));
            let corner = |a: f32, b: f32| Vertex {
                position: (n * 0.5 + u * a + v * b).to_array(),
                normal: *normal,
                colour: *colour,
            };
            [
                corner(-0.5, -0.5),
                corner(0.5, -0.5),
                corner(0.5, 0.5),
                corner(-0.5, -0.5),
                corner(0.5, 0.5),
                corner(-0.5, 0.5),
            ]
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use subspace_dashboard::gpu_view::glam::Vec3;

    use super::cube;

    #[test]
    fn the_cube_has_six_outward_faces() {
        let vertices = cube();
        assert_eq!(vertices.len(), 36);
        for triangle in vertices.chunks(3) {
            let [a, b, c] = [0, 1, 2].map(|index| Vec3::from(triangle[index].position));
            let facing = (b - a).cross(c - a).normalize();
            assert!(facing.dot(Vec3::from(triangle[0].normal)) > 0.99);
        }
    }
}
