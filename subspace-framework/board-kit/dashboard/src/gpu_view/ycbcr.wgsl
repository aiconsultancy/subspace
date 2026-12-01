// Converts an sRGB-encoded frame into the planes of a full-range BT.601
// `420f` pixel buffer, which GPUI Fast's `paint_surface` turns back into
// colour with the inverse of these coefficients.

@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var source_sampler: sampler;

struct Varyings {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

// One triangle that covers the target.
@vertex
fn fullscreen(@builtin(vertex_index) index: u32) -> Varyings {
    let uv = vec2<f32>(f32((index << 1u) & 2u), f32(index & 2u));
    var out: Varyings;
    out.position = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
    out.uv = uv;
    return out;
}

// Plane 0: one luma sample per pixel.
@fragment
fn luma(in: Varyings) -> @location(0) vec4<f32> {
    let rgb = textureLoad(source, vec2<i32>(in.position.xy), 0).rgb;
    let y = dot(rgb, vec3<f32>(0.299, 0.587, 0.114));
    return vec4<f32>(y, 0.0, 0.0, 1.0);
}

// Plane 1, half size: the blue and red differences of each 2 x 2 block. The
// linear sampler at the block's centre averages its four pixels.
@fragment
fn chroma(in: Varyings) -> @location(0) vec4<f32> {
    let rgb = textureSample(source, source_sampler, in.uv).rgb;
    let cb = dot(rgb, vec3<f32>(-0.168736, -0.331264, 0.5)) + 0.5;
    let cr = dot(rgb, vec3<f32>(0.5, -0.418688, -0.081312)) + 0.5;
    return vec4<f32>(cb, cr, 0.0, 1.0);
}
