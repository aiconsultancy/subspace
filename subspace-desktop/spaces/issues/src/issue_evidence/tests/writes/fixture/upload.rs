use serde_json::{Value, json};
use subspace_framework::client_test_support::Request;

use super::{EvidenceFixture, PATH, PNG, archived, bump_media_revision, problem};

const SHA: &str = "812bceb7008dd353b8cdf5f6fd8e80fd582b114bcb7ee1b6dd05a529bc382f50";

impl EvidenceFixture {
    pub(super) fn upload(&mut self, r: &Request, added: bool) -> (u16, String) {
        if let Some(status) = self.upload_refused {
            return (status, "{}".into());
        }
        let Some(row) = (if added {
            &mut self.added_row
        } else {
            &mut self.row
        })
        .as_mut() else {
            return (404, problem("evidence-not-found").to_string());
        };
        if self.archive_refused {
            row["canEdit"] = json!(false);
            let (status, body) = archived();
            return (status, body.to_string());
        }
        assert!(r.body.contains("name=\"file\""));
        assert!(r.bytes.windows(PNG.len()).any(|part| part == PNG));
        let entry = row["id"].as_str().unwrap().to_owned();
        let media = row["media"].as_array_mut().unwrap();
        let key = (
            entry.clone(),
            multipart_key(r)
                .expect("a screenshot request key")
                .to_owned(),
        );
        if let Some(original) = self.uploads.get(&key) {
            return (201, upload_reply(row, original.clone()));
        }
        let id = format!("screenshot-{}", media.len() + 1);
        let name = r
            .body
            .split("filename=\"")
            .nth(1)
            .unwrap()
            .split('"')
            .next()
            .unwrap();
        let image = json!({
            "id":id, "fileName":name, "contentType":"image/png", "sizeBytes":PNG.len(),
            "sha256":SHA, "url":format!("{PATH}/{entry}/images/{id}")
        });
        media.push(image.clone());
        bump_media_revision(row);
        self.uploads.insert(key, image.clone());
        (
            if self.drop_upload_reply { 0 } else { 201 },
            upload_reply(row, image),
        )
    }
}

fn upload_reply(row: &Value, mut image: Value) -> String {
    image["mediaRevision"] = row["mediaRevision"].clone();
    image["media"] = row["media"].clone();
    image.to_string()
}

pub(in crate::issue_evidence::tests::writes) fn multipart_key(r: &Request) -> Option<&str> {
    r.body
        .split_once("name=\"idempotencyKey\"\r\n\r\n")?
        .1
        .split_once("\r\n")
        .map(|(key, _)| key)
}
