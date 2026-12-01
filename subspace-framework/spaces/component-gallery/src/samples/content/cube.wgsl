// The gallery's lit cube: one colour per face, a key light and a rim.

struct Frame {
    view_projection: mat4x4<f32>,
    model: mat4x4<f32>,
    eye: vec4<f32>,
    background: vec4<f32>,
};

@group(0) @binding(0) var<uniform> frame: Frame;

struct Vertex {
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) colour: vec3<f32>,
};

struct Shaded {
    @builtin(position) clip: vec4<f32>,
    @location(0) world: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) colour: vec3<f32>,
};

@vertex
fn vertex(in: Vertex) -> Shaded {
    let world = frame.model * vec4<f32>(in.position, 1.0);
    var out: Shaded;
    out.clip = frame.view_projection * world;
    out.world = world.xyz;
    out.normal = (frame.model * vec4<f32>(in.normal, 0.0)).xyz;
    out.colour = in.colour;
    return out;
}

@fragment
fn fragment(in: Shaded) -> @location(0) vec4<f32> {
    let light = normalize(vec3<f32>(-0.5, 0.8, 0.6));
    let normal = normalize(in.normal);
    let view = normalize(frame.eye.xyz - in.world);
    let diffuse = max(dot(normal, light), 0.0);
    let half_vector = normalize(light + view);
    let specular = pow(max(dot(normal, half_vector), 0.0), 48.0) * 0.35;
    let rim = pow(1.0 - max(dot(normal, view), 0.0), 3.0) * 0.4;
    let lit = in.colour * (0.3 + 0.7 * diffuse) + vec3<f32>(specular + rim);
    return vec4<f32>(lit, 1.0);
}
