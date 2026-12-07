//! Shared fixtures: a fictional profile, invites and environments.
mod recovery;
mod saving;
mod storage;

use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};

use super::{Environment, Recovery};
use crate::launch::{Failure, PairingError, PairingProblem};

const API: &str = "https://api.example.com";
const CODE: &str = "spair1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OTHER_CODE: &str = "spair1.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const HEADSCALE_KEY: &str = "fixture-headscale-key-0001";

struct Profile {
    _folder: tempfile::TempDir,
    _sources: tempfile::TempDir,
    path: PathBuf,
    sources: PathBuf,
}

impl Profile {
    fn new() -> Self {
        let folder = tempfile::tempdir().unwrap();
        let sources = tempfile::tempdir().unwrap();
        Self {
            path: folder.path().to_owned(),
            sources: sources.path().to_owned(),
            _folder: folder,
            _sources: sources,
        }
    }

    fn connection(&self) -> PathBuf {
        self.path.join("connection.json")
    }

    fn recovery(&self, failure: &Failure, environment: Environment) -> Option<Recovery> {
        Recovery::detect(self.connection(), failure, environment)
    }

    fn source(&self, name: &str, contents: &str) -> PathBuf {
        let path = self.sources.join(name);
        fs::write(&path, contents).unwrap();
        path
    }

    fn device_invite(&self, api: &str) -> PathBuf {
        self.source("invite.subspace", &bundle(api))
    }

    fn read(&self, name: &str) -> Option<Vec<u8>> {
        fs::read(self.path.join(name)).ok()
    }

    fn settings(&self) -> Value {
        serde_json::from_slice(&self.read("connection.json").unwrap()).unwrap()
    }

    /// Every entry in the profile but the pairing lock, sorted.
    fn names(&self) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&self.path)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name != "paired-device.lock")
            .collect();
        names.sort();
        names
    }
}

fn bundle(api: &str) -> String {
    json!({
        "version": 1,
        "api_url": api,
        "network": {
            "control_url": "https://headscale.example.com",
            "api_address": "100.64.0.1",
            "irc_host": "irc.example.com",
            "irc_port": 6697,
            "irc_address": "100.64.0.2",
        },
        "headscale_key": HEADSCALE_KEY,
        "device_invite": CODE,
    })
    .to_string()
}

fn pairing() -> Environment {
    Environment {
        stamped_provider: "pairing".into(),
        ..Environment::default()
    }
}

fn pinned(api: &str) -> Environment {
    Environment {
        api_url: Some(api.into()),
        ..pairing()
    }
}

fn pairing_failure(profile: &Profile, kind: PairingProblem) -> Failure {
    Failure::Pairing(profile.path.clone(), PairingError::new(kind, "fixture"))
}
