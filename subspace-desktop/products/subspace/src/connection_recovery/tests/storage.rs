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

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt as _;
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
}

#[cfg(unix)]
fn mode(path: &Path) -> u32 {
    use std::os::unix::fs::PermissionsExt as _;
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

fn files() -> [File; 3] {
    [
        File::new("device-invite", CODE.into(), false),
        File::new("embedded-network.key", HEADSCALE_KEY.into(), false),
        File::new("connection.json", "{}".into(), false),
    ]
}

#[cfg(unix)]
#[test]
fn repeated_import_repairs_only_credential_permissions() {
    let profile = Profile::new();
    write::replace(&profile.path, &files()).unwrap();
    for name in ["device-invite", "embedded-network.key", "connection.json"] {
        set_mode(&profile.path.join(name), 0o644);
    }
    write::replace(&profile.path, &files()).unwrap();
    assert_eq!(mode(&profile.path.join("device-invite")), 0o600);
    assert_eq!(mode(&profile.path.join("embedded-network.key")), 0o600);
    assert_eq!(mode(&profile.connection()), 0o644);
    assert_eq!(
        profile.names(),
        ["connection.json", "device-invite", "embedded-network.key"]
    );
    write::replace_with(&profile.path, &files(), &mut |_| {
        panic!("identical private files must not be replaced")
    })
    .unwrap();
}

#[cfg(unix)]
#[test]
fn interrupted_permission_repair_restores_identical_original_bytes_and_modes() {
    let profile = Profile::new();
    for (name, contents, mode) in [
        ("device-invite", CODE, 0o644),
        ("embedded-network.key", HEADSCALE_KEY, 0o640),
    ] {
        let path = profile.path.join(name);
        fs::write(&path, format!("{contents}\n")).unwrap();
        set_mode(&path, mode);
    }
    let crashed = catch_unwind(AssertUnwindSafe(|| {
        write::replace_with(&profile.path, &files(), &mut |path| {
            assert!(!path.ends_with("connection.json"), "interrupted");
            Ok(())
        })
    }));
    assert!(crashed.is_err());
    assert_eq!(mode(&profile.path.join("device-invite")), 0o600);
    assert_eq!(mode(&profile.path.join("embedded-network.key")), 0o600);
    guard_startup(Some(&profile.connection())).unwrap();
    assert_eq!(mode(&profile.path.join("device-invite")), 0o644);
    assert_eq!(mode(&profile.path.join("embedded-network.key")), 0o640);
    assert_eq!(
        profile.read("device-invite").unwrap(),
        format!("{CODE}\n").as_bytes()
    );
    assert_eq!(
        profile.read("embedded-network.key").unwrap(),
        format!("{HEADSCALE_KEY}\n").as_bytes()
    );
    assert_eq!(profile.names(), ["device-invite", "embedded-network.key"]);
}

#[cfg(unix)]
#[test]
fn startup_recovers_identical_bytes_before_install_and_after_restore() {
    for name in ["device-invite", "embedded-network.key"] {
        for linked_backup in [true, false] {
            let profile = Profile::new();
            let path = profile.path.join(name);
            fs::write(&path, "fixture").unwrap();
            set_mode(&path, 0o644);
            let backup = format!("{name}.backup-1");
            if linked_backup {
                fs::hard_link(&path, profile.path.join(&backup)).unwrap();
            }
            let journal = json!({
                "version": 1, "committed": false,
                "files": [{"name": name, "backup": backup, "keep": false, "sha256": FIXTURE_HASH}],
            });
            fs::write(profile.path.join(write::JOURNAL), journal.to_string()).unwrap();
            guard_startup(Some(&profile.connection())).unwrap();
            assert_eq!(profile.names(), [name]);
            assert_eq!(profile.read(name).unwrap(), b"fixture");
            assert_eq!(mode(&path), 0o644);
        }
    }
}

#[cfg(unix)]
#[test]
fn committed_credentials_with_matching_bytes_but_public_modes_block_cleanup() {
    for name in ["device-invite", "embedded-network.key"] {
        let profile = Profile::new();
        let path = profile.path.join(name);
        fs::write(&path, "fixture").unwrap();
        set_mode(&path, 0o640);
        let backup = format!("{name}.backup-1");
        fs::write(profile.path.join(&backup), "original").unwrap();
        let journal = json!({
            "version": 1, "committed": true,
            "files": [{"name": name, "backup": backup, "keep": false, "sha256": FIXTURE_HASH}],
        });
        fs::write(profile.path.join(write::JOURNAL), journal.to_string()).unwrap();
        assert!(guard_startup(Some(&profile.connection())).is_err());
        assert!(profile.read(write::JOURNAL).is_some());
        assert_eq!(profile.read(&backup).unwrap(), b"original");
    }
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
        #[cfg(unix)]
        if name == "device-invite" {
            set_mode(&profile.path.join(name), 0o600);
        }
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
