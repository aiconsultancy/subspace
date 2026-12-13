use crate::{
    issue_evidence::{EvidenceTarget, EvidenceWriteError, IssueEvidenceUpload},
    uploads::ImageDeclaration,
};

use super::{Error, ISSUE, IssueEvidenceFields, Mock, client, entry, json};

#[test]
fn evidence_missing_types_are_decoded_without_using_the_detail() {
    let fields = IssueEvidenceFields::new("Playback", "Passed.", "", "").unwrap();
    for (kind, target) in [
        ("issue-not-found", EvidenceTarget::Issue),
        ("evidence-not-found", EvidenceTarget::Entry),
        ("evidence-image-not-found", EvidenceTarget::Image),
    ] {
        let mock = Mock::with_headers(move |_| {
            (
                404,
                vec![("Content-Type".into(), "Application/Problem+Json; charset=utf-8".into())],
                json!({"type":format!("urn:subspace:problem:{kind}"),"detail":"Different wording."}).to_string(),
            )
        });
        let api = client(&mock);
        assert_eq!(
            api.add_issue_evidence(ISSUE, &fields, uuid::Uuid::new_v4())
                .err(),
            Some(EvidenceWriteError::Missing(target))
        );
        assert_eq!(mock.requests().len(), 1);
    }
}

#[test]
fn evidence_replay_problems_are_typed() {
    let fields = IssueEvidenceFields::new("Playback", "Passed.", "", "").unwrap();
    for (status, kind, expected) in [
        (410, "evidence-removed", EvidenceWriteError::Removed),
        (
            409,
            "upload-in-progress",
            EvidenceWriteError::UploadInProgress,
        ),
    ] {
        let mock = Mock::with_headers(move |_| {
            (
                status,
                vec![("Content-Type".into(), "application/problem+json".into())],
                json!({"type":format!("urn:subspace:problem:{kind}")}).to_string(),
            )
        });
        assert_eq!(
            client(&mock)
                .add_issue_evidence(ISSUE, &fields, uuid::Uuid::new_v4())
                .err(),
            Some(expected)
        );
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
        api.add_issue_evidence("SUB-1", &fields, uuid::Uuid::new_v4())
            .err(),
        api.edit_issue_evidence("SUB-1", "entry", 1, &edits).err(),
        api.remove_issue_evidence("SUB-1", "entry", 1).err(),
        api.remove_issue_evidence_image("SUB-1", "entry", "image")
            .err(),
        api.upload_issue_evidence_image(
            "SUB-1",
            "entry",
            &declaration,
            &bytes,
            uuid::Uuid::new_v4(),
        )
        .err(),
    ] {
        assert_eq!(
            result,
            Some(EvidenceWriteError::Transport(Error::InvalidRequest))
        );
    }
    assert!(mock.requests().is_empty());
    assert_eq!(
        api.add_issue_evidence(ISSUE, &fields, uuid::Uuid::new_v4())
            .unwrap()
            .issue_id,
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
        let image = json!({
            "id":"screenshot", "fileName":"Fixture.png", "contentType":"image/png",
            "sizeBytes":LIMIT, "sha256":sha256, "url":"https://example.com/fixture"
        });
        let mut reply = image.clone();
        reply["mediaRevision"] = json!(17);
        reply["media"] = json!([image]);
        (201, reply.to_string())
    });
    let api = client(&mock);
    let image = api
        .upload_issue_evidence_image(ISSUE, "entry", &declaration, &bytes, uuid::Uuid::new_v4())
        .unwrap();
    assert_eq!(image.image.size_bytes, LIMIT as i64);
    assert_eq!(image.media_revision, 17);
    assert!(image.media == [image.image]);
    let bytes = png_at_size(LIMIT + 1);
    assert!(ImageDeclaration::new("Fixture.png", "image/png", &bytes).is_err());
    assert_eq!(
        api.upload_issue_evidence_image(ISSUE, "entry", &declaration, &bytes, uuid::Uuid::new_v4())
            .err(),
        Some(EvidenceWriteError::Transport(Error::InvalidRequest))
    );
    assert_eq!(mock.requests().len(), 1);
}

#[test]
fn evidence_entries_and_uploads_require_a_media_revision() {
    let mut reply = entry("entry", ISSUE)["media"][0].clone();
    assert!(serde_json::from_value::<IssueEvidenceUpload>(reply.clone()).is_err());

    reply["mediaRevision"] = json!(1);
    assert!(serde_json::from_value::<IssueEvidenceUpload>(reply.clone()).is_err());
    reply.as_object_mut().unwrap().remove("mediaRevision");
    reply["media"] = json!([]);
    assert!(serde_json::from_value::<IssueEvidenceUpload>(reply).is_err());

    let mut row = entry("entry", ISSUE);
    row.as_object_mut().unwrap().remove("mediaRevision");
    assert!(serde_json::from_value::<crate::issue_evidence::IssueEvidence>(row).is_err());
}

#[test]
fn an_upload_sends_the_request_key_and_returns_a_size_refusal() {
    let key = uuid::Uuid::new_v4();
    let bytes = png_bytes();
    let declaration = ImageDeclaration::new("Fixture.png", "image/png", &bytes).unwrap();
    let mock = Mock::new(move |request| {
        assert!(request.body.contains("name=\"idempotencyKey\""));
        assert!(request.body.contains(&key.to_string()));
        (413, String::new())
    });
    let api = client(&mock);
    assert_eq!(
        api.upload_issue_evidence_image(ISSUE, "entry", &declaration, &bytes, key)
            .err(),
        Some(EvidenceWriteError::Transport(Error::UnexpectedStatus(413)))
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
    png.extend(crc32fast::hash(&png[chunk..]).to_be_bytes());
    png.extend(end);
    png
}

fn png_bytes() -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(1, 1)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}
