use super::decode;
use image::{ImageBuffer, ImageFormat, Rgba};
use std::io::Cursor;
use std::sync::OnceLock;

fn png(width: u32, height: u32) -> Vec<u8> {
    let image = ImageBuffer::from_pixel(width, height, Rgba([255_u8, 20, 10, 255]));
    let mut bytes = Cursor::new(Vec::new());
    image.write_to(&mut bytes, ImageFormat::Png).unwrap();
    bytes.into_inner()
}

fn large_png() -> &'static [u8] {
    static PNG: OnceLock<Vec<u8>> = OnceLock::new();
    PNG.get_or_init(|| png(3000, 3000))
}

#[test]
fn decoding_converts_to_gpui_bgra_and_rejects_unsafe_images() {
    let image = decode(&png(2, 1), "image/png").unwrap();
    assert_eq!(
        image.as_bytes(0).unwrap(),
        &[10, 20, 255, 255, 10, 20, 255, 255]
    );
    assert_eq!(image.frame_count(), 1);
    assert!(decode(b"<svg></svg>", "image/svg+xml").is_err());
    assert!(decode(b"not an image", "image/png").is_err());
    assert!(decode(&vec![0; 8 * 1024 * 1024 + 1], "image/png").is_err());
    assert!(
        decode(&png(8193, 1), "image/png")
            .unwrap_err()
            .contains("exceeds")
    );
    assert!(decode(large_png(), "image/png").is_err());
}

#[test]
fn service_decode_limits_allow_larger_rasters_without_changing_default_budgets() {
    use super::{DecodeLimits, decode_with_limits};
    let bytes = large_png();
    assert!(decode(bytes, "image/png").is_err());
    let limits = DecodeLimits {
        encoded_bytes: 10 * 1024 * 1024,
        dimension: 4096,
        pixels: 16_777_216,
    };
    assert_eq!(
        decode_with_limits(bytes, "image/png", limits)
            .unwrap()
            .size(0)
            .width
            .0,
        3000
    );
    assert!(decode_with_limits(&png(4097, 1), "image/png", limits).is_err());
}

#[test]
fn thumbnails_keep_aspect_ratio_and_do_not_upscale() {
    use super::{DecodeLimits, decode_thumbnail};
    let read = |width, height| {
        decode_thumbnail(
            &png(width, height),
            "image/png",
            DecodeLimits::default(),
            512,
        )
        .unwrap()
        .size(0)
    };
    let wide = read(2048, 1024);
    assert_eq!((wide.width.0, wide.height.0), (512, 256));
    let small = read(120, 240);
    assert_eq!((small.width.0, small.height.0), (120, 240));
}
