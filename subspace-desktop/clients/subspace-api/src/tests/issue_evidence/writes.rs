use crate::uploads::ImageDeclaration;

use super::{Error, ISSUE, IssueEvidenceFields, Mock, client, entry, json};

#[test]
fn evidence_add_and_remove_distinguish_missing_routes_from_missing_records() {
    let fields = IssueEvidenceFields::new("Playback", "Passed.", "", "").unwrap();
    for (status, content_type, expected) in [
        (404, "application/json", Error::Unsupported),
        (
            404,
            "Application/Problem+Json; charset=utf-8",
            Error::NotFound,
        ),
        (405, "application/json", Error::Unsupported),
        (501, "application/json", Error::Unsupported),
    ] {
        let mock = Mock::with_headers(move |_| {
            (
                status,
                vec![("Content-Type".into(), content_type.into())],
                "{}".into(),
            )
        });
        let api = client(&mock);
        assert_eq!(api.add_issue_evidence(ISSUE, &fields).err(), Some(expected));
        assert_eq!(
            api.remove_issue_evidence(ISSUE, "entry", 1).err(),
            Some(expected)
        );
        assert_eq!(mock.requests().len(), 2);
    }
}

#[test]
fn evidence_writes_require_an_issue_uuid_before_sending() {
    let mock = Mock::new(|_| (200, entry("entry", ISSUE).to_string()));
    let api = client(&mock);
    let fields = IssueEvidenceFields::new("Playback", "Passed.", "", "").unwrap();
    let edits = fields
        .edited(Some("Another title"), None, None, None)
        .unwrap();
    let bytes = png_bytes();
    let declaration = ImageDeclaration::new("Fixture.png", "image/png", &bytes).unwrap();
    for result in [
        api.add_issue_evidence("SUB-1", &fields).err(),
        api.edit_issue_evidence("SUB-1", "entry", 1, &edits).err(),
        api.remove_issue_evidence("SUB-1", "entry", 1).err(),
        api.remove_issue_evidence_image("SUB-1", "entry", "image")
            .err(),
        api.upload_issue_evidence_image("SUB-1", "entry", &declaration, &bytes)
            .err(),
    ] {
        assert_eq!(result, Some(Error::InvalidRequest));
    }
    assert!(mock.requests().is_empty());
    assert_eq!(
        api.add_issue_evidence(ISSUE, &fields).unwrap().issue_id,
        ISSUE
    );
}

#[test]
fn evidence_upload_accepts_exactly_ten_mib_and_refuses_one_byte_more() {
    const LIMIT: usize = 10 * 1024 * 1024;
    let bytes = png_at_size(LIMIT);
    let declaration = ImageDeclaration::new("Fixture.png", "image/png", &bytes).unwrap();
    let sha256 = declaration.sha256.clone();
    let mock = Mock::new(move |_| {
        (
            201,
            json!({
                "id":"screenshot", "fileName":"Fixture.png", "contentType":"image/png",
                "sizeBytes":LIMIT, "sha256":sha256, "url":"https://example.com/fixture"
            })
            .to_string(),
        )
    });
    let api = client(&mock);
    let image = api
        .upload_issue_evidence_image(ISSUE, "entry", &declaration, &bytes)
        .unwrap();
    assert_eq!(image.size_bytes, LIMIT as i64);
    let bytes = png_at_size(LIMIT + 1);
    assert!(ImageDeclaration::new("Fixture.png", "image/png", &bytes).is_err());
    assert_eq!(
        api.upload_issue_evidence_image(ISSUE, "entry", &declaration, &bytes)
            .err(),
        Some(Error::InvalidRequest)
    );
    assert_eq!(mock.requests().len(), 1);
}

fn png_at_size(size: usize) -> Vec<u8> {
    let mut png = png_bytes();
    let end = png.split_off(png.len() - 12);
    let data_size = u32::try_from(size - png.len() - 12 - end.len()).unwrap();
    png.extend(data_size.to_be_bytes());
    let chunk = png.len();
    png.extend(b"prVt");
    png.resize(size - 4 - end.len(), 0);
    png.extend(png_crc(&png[chunk..]).to_be_bytes());
    png.extend(end);
    png
}

fn png_crc(bytes: &[u8]) -> u32 {
    const POLYNOMIAL: u32 = 0xedb8_8320;
    let mut crc = u32::MAX;
    for &byte in bytes {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (POLYNOMIAL * (crc & 1));
        }
    }
    !crc
}

fn png_bytes() -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(1, 1)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}
