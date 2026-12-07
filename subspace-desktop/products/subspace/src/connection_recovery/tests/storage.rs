//! The save transaction: conflicts, interruptions and startup recovery.
use std::fs;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;

use serde_json::json;

use super::{CODE, HEADSCALE_KEY, OTHER_CODE, Profile};
use crate::connection_recovery::guard_startup;
use crate::connection_recovery::write::{self, File};

const HASH: &str = "0000000000000000000000000000000000000000000000000000000000000000";
const FIXTURE_HASH: &str = "f16d05ec6b29248d2c61adb1e9263f78e4f7bace1b955014a2d17872cfe4064d";

fn files() -> [File; 3] {
    [
        File::new("device-invite", CODE.into(), false),
        File::new("embedded-network.key", HEADSCALE_KEY.into(), false),
        File::new("connection.json", "{}".into(), false),
    ]
}

#[test]
fn a_conflict_part_way_restores_every_file() {
    let profile = Profile::new();
    fs::write(profile.path.join("device-invite"), OTHER_CODE).unwrap();
    let error = write::replace_with(&profile.path, &files(), &mut |path: &Path| {
        if path.ends_with("connection.json") {
            fs::write(path, "appeared")?;
        }
        Ok(())
    })
    .unwrap_err();
    assert!(error.contains("connection.json"), "{error}");
    assert_eq!(
        profile.read("device-invite").unwrap(),
        OTHER_CODE.as_bytes()
    );
    assert_eq!(profile.read("connection.json").unwrap(), b"appeared");
    assert_eq!(profile.names(), ["connection.json", "device-invite"]);
}

#[test]
fn startup_undoes_an_interrupted_save_before_anything_reads_the_profile() {
    let profile = Profile::new();
    fs::write(profile.path.join("device-invite"), OTHER_CODE).unwrap();
    fs::write(
        profile.connection(),
        r#"{"api_url": "https://old.example.com"}"#,
    )
    .unwrap();
    // The save stops dead before the connection file, as a crash would.
    let crashed = catch_unwind(AssertUnwindSafe(|| {
        write::replace_with(&profile.path, &files(), &mut |path: &Path| {
            assert!(!path.ends_with("connection.json"), "interrupted");
            Ok(())
        })
    }));
    assert!(crashed.is_err());
    assert_eq!(
        profile.read("device-invite").unwrap(),
        format!("{CODE}\n").as_bytes()
    );
    assert!(profile.read(write::JOURNAL).is_some());

    guard_startup(Some(&profile.connection())).unwrap();
    assert_eq!(
        profile.read("device-invite").unwrap(),
        OTHER_CODE.as_bytes()
    );
    assert_eq!(
        profile.read("connection.json").unwrap(),
        br#"{"api_url": "https://old.example.com"}"#
    );
    assert_eq!(profile.names(), ["connection.json", "device-invite"]);
}

#[test]
fn startup_refuses_to_use_a_profile_when_the_old_invite_cannot_be_restored() {
    let profile = Profile::new();
    fs::write(profile.path.join("device-invite"), OTHER_CODE).unwrap();
    let crashed = catch_unwind(AssertUnwindSafe(|| {
        write::replace_with(&profile.path, &files(), &mut |path: &Path| {
            assert!(!path.ends_with("connection.json"), "interrupted");
            Ok(())
        })
    }));
    assert!(crashed.is_err());
    let backup = profile
        .names()
        .into_iter()
        .find(|name| name.starts_with("device-invite.backup-"))
        .unwrap();
    fs::remove_file(profile.path.join(backup)).unwrap();
    assert!(guard_startup(Some(&profile.connection())).is_err());
    assert!(profile.read(write::JOURNAL).is_some());
}

#[test]
fn startup_finishes_a_committed_save_dropping_only_unneeded_backups() {
    let profile = Profile::new();
    for name in [
        "connection.json",
        "connection.json.backup-1",
        "device-invite",
        "device-invite.backup-1",
    ] {
        fs::write(profile.path.join(name), "fixture").unwrap();
    }
    let journal = json!({
        "version": 1, "committed": true,
        "files": [
            {"name": "connection.json", "backup": "connection.json.backup-1", "keep": true, "sha256": FIXTURE_HASH},
            {"name": "device-invite", "backup": "device-invite.backup-1", "keep": false, "sha256": FIXTURE_HASH},
        ],
    });
    fs::write(profile.path.join(write::JOURNAL), journal.to_string()).unwrap();
    guard_startup(Some(&profile.connection())).unwrap();
    assert_eq!(
        profile.names(),
        [
            "connection.json",
            "connection.json.backup-1",
            "device-invite"
        ]
    );
}

#[test]
fn startup_blocks_if_a_committed_connection_set_is_incomplete() {
    let profile = Profile::new();
    fs::write(profile.path.join("device-invite.backup-1"), "old invite").unwrap();
    let journal = json!({
        "version": 1, "committed": true,
        "files": [
            {"name": "device-invite", "backup": "device-invite.backup-1", "keep": false, "sha256": FIXTURE_HASH},
        ],
    });
    fs::write(profile.path.join(write::JOURNAL), journal.to_string()).unwrap();
    assert!(guard_startup(Some(&profile.connection())).is_err());
    assert_eq!(
        profile.read("device-invite.backup-1").unwrap(),
        b"old invite"
    );
}

#[test]
fn startup_cleans_up_a_backup_link_created_before_replacement() {
    let profile = Profile::new();
    let invite = profile.path.join("device-invite");
    fs::write(&invite, "old invite").unwrap();
    fs::hard_link(&invite, profile.path.join("device-invite.backup-1")).unwrap();
    let journal = json!({
        "version": 1, "committed": false,
        "files": [
            {"name": "device-invite", "backup": "device-invite.backup-1", "keep": false, "sha256": FIXTURE_HASH},
        ],
    });
    fs::write(profile.path.join(write::JOURNAL), journal.to_string()).unwrap();
    guard_startup(Some(&profile.connection())).unwrap();
    assert_eq!(profile.names(), ["device-invite"]);
    assert_eq!(profile.read("device-invite").unwrap(), b"old invite");
}

#[test]
fn startup_leaves_a_journal_it_cannot_trust_and_everything_it_names() {
    let profile = Profile::new();
    fs::write(profile.path.join("device-invite"), "fixture").unwrap();
    for files in [
        json!([{"name": "../outside", "backup": null, "keep": false, "sha256": HASH}]),
        json!([{"name": "device-invite", "backup": "../elsewhere", "keep": false, "sha256": HASH}]),
        json!([{"name": "device-invite", "backup": "other.backup-1", "keep": false, "sha256": HASH}]),
    ] {
        let journal = json!({ "version": 1, "committed": false, "files": files });
        fs::write(profile.path.join(write::JOURNAL), journal.to_string()).unwrap();
        assert!(guard_startup(Some(&profile.connection())).is_err());
        assert_eq!(profile.names(), [write::JOURNAL, "device-invite"]);
    }
}

#[test]
fn startup_without_a_journal_touches_nothing() {
    let profile = Profile::new();
    guard_startup(Some(&profile.connection())).unwrap();
    guard_startup(None).unwrap();
    assert!(fs::read_dir(&profile.path).unwrap().next().is_none());
}
