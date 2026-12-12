use std::sync::{Arc, Mutex};

use serde_json::{Value, json};
use subspace_framework::client_test_support::Request;

use super::super::{entry, page};
use crate::tests::offline::{Offline, detail, offline_with_headers};

pub(super) const ISSUE: &str = "00000000-0000-4000-8000-00000000000a";
pub(super) const PATH: &str = "/api/v1/issues/00000000-0000-4000-8000-00000000000a/evidence";
pub(super) const PNG: &[u8] = &[
    137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0,
    0, 0, 144, 119, 83, 222, 0, 0, 0, 12, 73, 68, 65, 84, 120, 156, 99, 48, 78, 155, 9, 0, 2, 2, 1,
    51, 86, 135, 226, 84, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130,
];
const SHA: &str = "812bceb7008dd353b8cdf5f6fd8e80fd582b114bcb7ee1b6dd05a529bc382f50";

#[derive(Default)]
pub(super) struct EvidenceFixture {
    pub(super) row: Option<Value>,
    pub(super) added_row: Option<Value>,
    pub(super) upload_refused: Option<u16>,
    pub(super) write_refused: Option<u16>,
    pub(super) read_failed: bool,
    pub(super) issue_missing: bool,
    pub(super) issue_offline: bool,
    pub(super) viewer: bool,
    pub(super) conflict: bool,
    pub(super) missing_removal: bool,
    pub(super) missing_edit: bool,
    pub(super) drop_add_reply: bool,
    pub(super) malformed_add_reply: bool,
    pub(super) uppercase_add_reply: bool,
}

impl EvidenceFixture {
    fn respond(&mut self, r: &Request) -> Option<(u16, String)> {
        let path = r.path.split('?').next()?;
        let route = path.strip_prefix(PATH).unwrap_or(path);
        let evidence = path.starts_with(PATH);
        let body = || serde_json::from_str::<Value>(&r.body).unwrap();
        let reply = match (r.method.as_str(), route) {
            ("GET", "") if self.issue_missing => (404, json!({"title":"Issue not found."})),
            ("GET", "") if self.read_failed => (503, json!({})),
            ("GET", "") => (
                200,
                page(self.row.iter().chain(&self.added_row).cloned().collect()),
            ),
            ("POST", "") => return Some(self.add_entry(body())),
            ("PATCH", "/entry-a") => self.edit_entry(body()),
            ("POST", "/entry-a/images") => {
                if let Some(status) = self.upload_refused {
                    return Some((status, "{}".into()));
                }
                (201, self.upload(r))
            }
            ("POST", "/entry-a/images/screenshot-1/remove") => {
                assert!(r.body.is_empty());
                let row = self.row.as_mut().unwrap();
                row["media"].as_array_mut().unwrap().remove(0);
                (200, row.clone())
            }
            ("POST", "/entry-a/remove") => self.remove_entry(body()),
            ("GET", _) if !evidence => self.read_other(path)?,
            _ => return None,
        };
        Some((reply.0, reply.1.to_string()))
    }

    fn add_entry(&mut self, body: Value) -> (u16, String) {
        if self.issue_missing {
            return (404, json!({"title":"Issue not found."}).to_string());
        }
        if let Some(code) = self.write_refused {
            return (code, "{}".into());
        }
        let id = if self.row.is_some() {
            "entry-b"
        } else {
            "entry-a"
        };
        let mut row = entry(id, body["title"].as_str().unwrap(), &[], 0);
        row["issueId"] = json!(ISSUE);
        row["note"] = body["note"].clone();
        if self.row.is_some() {
            self.added_row = Some(row.clone());
        } else {
            self.row = Some(row.clone());
        }
        if self.uppercase_add_reply {
            row["issueId"] = json!(ISSUE.to_uppercase());
        }
        if self.malformed_add_reply {
            return (201, "{".into());
        }
        (if self.drop_add_reply { 0 } else { 201 }, row.to_string())
    }

    fn edit_entry(&mut self, body: Value) -> (u16, Value) {
        if self.conflict {
            return self.change_entry_elsewhere();
        }
        if self.missing_edit {
            self.row = None;
            return (404, json!({"status":404, "title":"Evidence not found"}));
        }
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
            (404, json!({"status":404, "title":"Evidence not found"}))
        } else {
            (200, row)
        }
    }

    fn read_other(&self, path: &str) -> Option<(u16, Value)> {
        Some(match ("GET", path) {
            ("GET", "/api/v1/issues/SUB-1") if self.issue_offline => (0, Value::Null),
            ("GET", "/api/v1/issues/SUB-1") => {
                let mut issue = detail("1");
                issue["id"] = json!(ISSUE);
                (200, issue)
            }
            ("GET", "/api/v1/issues/SUB-404") => (404, json!({})),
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
                    "issueId":ISSUE, "version":1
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
            "sha256":SHA, "url":format!("{PATH}/entry-a/images/{id}")
        });
        media.push(image.clone());
        image
    }
}

pub(super) fn fixture(state: EvidenceFixture) -> (Offline, Arc<Mutex<EvidenceFixture>>) {
    fixture_with(state, |_| {})
}

pub(super) fn fixture_with(
    mut state: EvidenceFixture,
    after_reply: impl Fn(&Request) + Send + Sync + 'static,
) -> (Offline, Arc<Mutex<EvidenceFixture>>) {
    if let Some(row) = &mut state.row {
        row["issueId"] = json!(ISSUE);
    }
    let state = Arc::new(Mutex::new(state));
    let remote = state.clone();
    (
        offline_with_headers(move |r| {
            let (status, body) = remote.lock().unwrap().respond(r)?;
            after_reply(r);
            let mut headers = Vec::new();
            if status == 404 && body.contains("not found") {
                headers.push(("Content-Type".into(), "application/problem+json".into()));
            }
            Some((status, headers, body))
        }),
        state,
    )
}
