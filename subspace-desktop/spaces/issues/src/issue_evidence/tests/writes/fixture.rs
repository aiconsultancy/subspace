use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use subspace_framework::client_test_support::Request;

use super::super::{PATH, entry, page};
use crate::tests::offline::{Offline, offline_with};

pub(super) const ENTRY_PATH: &str = "/api/v1/issues/1/evidence/entry-a";
pub(super) const PNG: &[u8] = &[
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0,
    0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 156, 99, 48, 78, 155, 9, 0, 2, 2, 1,
    51, 86, 135, 226, 84, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];
const SHA: &str = "812bceb7008dd353b8cdf5f6fd8e80fd582b114bcb7ee1b6dd05a529bc382f50";

#[derive(Default)]
pub(super) struct EvidenceFixture {
    pub(super) row: Option<Value>,
    pub(super) upload_refused: bool,
    pub(super) write_refused: Option<u16>,
    pub(super) read_failed: bool,
    pub(super) viewer: bool,
    pub(super) conflict: bool,
    pub(super) missing_removal: bool,
}

impl EvidenceFixture {
    fn respond(&mut self, r: &Request) -> Option<(u16, String)> {
        let path = r.path.split('?').next()?;
        let body = || serde_json::from_str::<Value>(&r.body).unwrap();
        let reply = match (r.method.as_str(), path) {
            ("GET", PATH) if self.read_failed => (503, json!({})),
            ("GET", PATH) => (200, page(self.row.clone().into_iter().collect())),
            ("POST", PATH) => {
                if let Some(code) = self.write_refused {
                    return Some((code, "{}".into()));
                }
                let body = body();
                let mut row = entry("entry-a", body["title"].as_str().unwrap(), &[], 0);
                row["note"] = body["note"].clone();
                self.row = Some(row.clone());
                (201, row)
            }
            ("PATCH", ENTRY_PATH) if self.conflict => self.change_entry_elsewhere(),
            ("PATCH", ENTRY_PATH) => {
                let body = body();
                let row = self.row.as_mut().unwrap();
                assert_eq!(body["version"], row["version"]);
                for key in ["title", "note", "pullRequestUrl", "commitSha"] {
                    if let Some(value) = body.get(key) {
                        row[key] = value.clone();
                    }
                }
                row["version"] = json!(row["version"].as_u64().unwrap() + 1);
                (200, row.clone())
            }
            ("POST", "/api/v1/issues/1/evidence/entry-a/images") if self.upload_refused => {
                (503, json!({}))
            }
            ("POST", "/api/v1/issues/1/evidence/entry-a/images") => (201, self.upload(r)),
            ("POST", "/api/v1/issues/1/evidence/entry-a/images/screenshot-1/remove") => {
                assert!(r.body.is_empty());
                let row = self.row.as_mut().unwrap();
                row["media"].as_array_mut().unwrap().remove(0);
                (200, row.clone())
            }
            ("POST", "/api/v1/issues/1/evidence/entry-a/remove") => self.remove_entry(body()),
            ("GET", _) => self.read_other(path)?,
            _ => return None,
        };
        Some((reply.0, reply.1.to_string()))
    }

    fn change_entry_elsewhere(&mut self) -> (u16, Value) {
        let row = self.row.as_mut().unwrap();
        row["version"] = json!(2);
        row["title"] = json!("Another person's change");
        row["commitSha"] = json!("9a8b7c6");
        row["pullRequestUrl"] = Value::Null;
        self.conflict = false;
        (409, json!({}))
    }

    fn remove_entry(&mut self, body: Value) -> (u16, Value) {
        if self.conflict {
            return self.change_entry_elsewhere();
        }
        let row = self.row.take().unwrap();
        assert_eq!(body["version"], row["version"]);
        if self.missing_removal {
            self.read_failed = true;
            (404, json!({}))
        } else {
            (200, row)
        }
    }

    fn read_other(&self, path: &str) -> Option<(u16, Value)> {
        Some(match ("GET", path) {
            ("GET", "/api/v1/projects") if self.viewer => (
                200,
                page(vec![json!({
                    "id":"project-SUB", "key":"SUB", "name":"Fixture project", "defaultStateId":"state-started",
                    "access":{"source":"direct", "canEditWork":false}
                })]),
            ),
            ("GET", path) if path.ends_with("/attachments") => (
                200,
                page(vec![json!({
                    "mediaId":"fixture-attachment","kind":"file","fileName":"fixture.txt","contentType":"text/plain",
                    "sizeBytes":7,"sha256":"fixture","url":"/api/v1/issues/attachments/fixture-attachment",
                    "issueId":"1", "version":1
                })]),
            ),
            _ => return None,
        })
    }

    fn upload(&mut self, r: &Request) -> Value {
        assert!(r.body.contains("name=\"file\""));
        assert!(r.bytes.windows(PNG.len()).any(|part| part == PNG));
        let row = self.row.as_mut().unwrap();
        let media = row["media"].as_array_mut().unwrap();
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
            "sha256":SHA, "url":format!("{ENTRY_PATH}/images/{id}")
        });
        media.push(image.clone());
        image
    }
}

pub(super) fn fixture(state: EvidenceFixture) -> (Offline, Arc<Mutex<EvidenceFixture>>) {
    let state = Arc::new(Mutex::new(state));
    let remote = state.clone();
    (
        offline_with(move |r| remote.lock().unwrap().respond(r)),
        state,
    )
}
