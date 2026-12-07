//! What saving writes: kept settings, backups and refused files.
use std::fs;

use super::{API, CODE, OTHER_CODE, Profile, pinned};
use crate::connection::PairingTransport;
use crate::connection_recovery::{Choice, Environment, Recovery};
use crate::launch::Failure;

#[test]
fn a_second_setup_window_cannot_replace_a_saved_setup() {
    let profile = Profile::new();
    let first = Recovery::fixture(&profile.path).unwrap();
    let stale = Recovery::fixture(&profile.path).unwrap();
    let sign_in = |text| Choice::System {
        address: API.into(),
        invite: Some(profile.source("sign-in", text)),
    };
    first.save(sign_in(CODE), false).unwrap();
    let invite = profile.read("device-invite").unwrap();
    let error = stale.save(sign_in(OTHER_CODE), false).unwrap_err();
    assert!(error.contains("profile changed"), "{error}");
    assert_eq!(profile.read("device-invite").unwrap(), invite);
}

#[cfg(unix)]
#[test]
fn system_setup_leaves_an_unreadable_headscale_key_alone() {
    use std::os::unix::fs::PermissionsExt as _;

    let profile = Profile::new();
    let key = profile.path.join("embedded-network.key");
    fs::write(&key, "fixture-headscale-key").unwrap();
    fs::set_permissions(&key, fs::Permissions::from_mode(0o000)).unwrap();
    let recovery = Recovery::fixture(&profile.path).unwrap();
    let device = recovery
        .read_device_invite(&profile.device_invite(API))
        .unwrap();
    let refused = recovery.save(Choice::Embedded(device), false).unwrap_err();
    assert!(
        refused.contains("could not check embedded-network.key"),
        "{refused}"
    );
    let sign_in = profile.source("sign-in", CODE);
    recovery
        .save(
            Choice::System {
                address: API.into(),
                invite: Some(sign_in),
            },
            false,
        )
        .unwrap();
    assert_eq!(profile.settings()["pairing_transport"], "system");
    assert_eq!(fs::metadata(&key).unwrap().permissions().mode() & 0o777, 0);
}

#[test]
fn replaced_credentials_leave_no_backup() {
    let profile = Profile::new();
    fs::write(profile.path.join("device-invite"), OTHER_CODE).unwrap();
    fs::write(profile.path.join("embedded-network.key"), "old-key-0000").unwrap();
    let recovery = Recovery::fixture(&profile.path).unwrap();
    let invite = recovery
        .read_device_invite(&profile.device_invite(API))
        .unwrap();
    recovery.save(Choice::Embedded(invite), false).unwrap();
    assert_eq!(
        profile.names(),
        [
            "connection.json",
            "device-invite",
            "embedded-network.json",
            "embedded-network.key"
        ]
    );
}

#[cfg(unix)]
#[test]
fn a_read_only_file_is_not_replaced() {
    use std::os::unix::fs::PermissionsExt as _;
    let profile = Profile::new();
    let network = profile.path.join("embedded-network.json");
    fs::write(&network, "{}").unwrap();
    fs::set_permissions(&network, fs::Permissions::from_mode(0o400)).unwrap();
    let recovery = Recovery::fixture(&profile.path).unwrap();
    let invite = recovery
        .read_device_invite(&profile.device_invite(API))
        .unwrap();
    let error = recovery.save(Choice::Embedded(invite), false).unwrap_err();
    assert!(error.contains("read-only"), "{error}");
    assert_eq!(profile.read("embedded-network.json").unwrap(), b"{}");
    assert_eq!(profile.names(), ["embedded-network.json"]);
}

#[test]
fn a_build_that_does_not_pair_by_default_records_pairing_in_the_file() {
    let profile = Profile::new();
    let failure = Failure::MissingPairingNetwork(profile.path.clone());
    let environment = Environment {
        stamped_provider: "workos".into(),
        ..Environment::default()
    };
    let recovery = profile.recovery(&failure, environment).unwrap();
    let invite = recovery
        .read_device_invite(&profile.device_invite(API))
        .unwrap();
    recovery.save(Choice::Embedded(invite), false).unwrap();
    assert_eq!(profile.settings()["identity_provider"], "pairing");
}

#[test]
fn a_wrong_address_or_route_entry_is_repaired_keeping_the_rest() {
    for original in [
        r#"{"api_url": 3, "identity_provider": "pairing", "dev_name": "Fixture"}"#,
        r#"{"api_url": "https://old.example.com", "pairing_transport": "auto",
            "identity_provider": "pairing", "dev_name": "Fixture"}"#,
    ] {
        let profile = Profile::new();
        fs::write(profile.connection(), original).unwrap();
        let failure = Failure::File(profile.connection(), "fixture".into());
        let recovery = profile.recovery(&failure, Environment::default()).unwrap();
        assert!(!recovery.malformed, "{original}");
        assert_eq!(recovery.transport, PairingTransport::Embedded);
        let invite = recovery
            .read_device_invite(&profile.device_invite(API))
            .unwrap();
        recovery.save(Choice::Embedded(invite), false).unwrap();
        let settings = profile.settings();
        assert_eq!(settings["api_url"], API, "{original}");
        assert_eq!(settings["dev_name"], "Fixture", "{original}");
        assert!(
            settings
                .get("pairing_transport")
                .is_none_or(|route| route == "embedded")
        );
        assert!(!profile.names().iter().any(|name| name.contains("backup")));
    }
}

#[test]
fn a_pinned_address_replaces_only_an_entry_that_stops_the_file_loading() {
    let profile = Profile::new();
    fs::write(
        profile.connection(),
        r#"{"api_url": ["x"], "identity_provider": "pairing"}"#,
    )
    .unwrap();
    let failure = Failure::File(profile.connection(), "fixture".into());
    let recovery = profile.recovery(&failure, pinned(API)).unwrap();
    let invite = recovery
        .read_device_invite(&profile.device_invite(API))
        .unwrap();
    recovery.save(Choice::Embedded(invite), false).unwrap();
    assert_eq!(profile.settings()["api_url"], API);
}

#[test]
fn malformed_settings_are_replaced_only_when_confirmed_and_kept_as_a_backup() {
    let profile = Profile::new();
    fs::write(profile.connection(), "{ not json").unwrap();
    let failure = Failure::File(profile.connection(), "fixture".into());
    // Without any sign of pairing, it is not the window's to fix.
    let other = Environment {
        stamped_provider: "workos".into(),
        ..Environment::default()
    };
    assert!(profile.recovery(&failure, other.clone()).is_none());
    fs::write(profile.path.join("embedded-network.json"), "{}").unwrap();
    let recovery = profile.recovery(&failure, other).unwrap();
    assert!(recovery.malformed);

    let choose = || {
        recovery
            .read_device_invite(&profile.device_invite(API))
            .unwrap()
    };
    assert!(recovery.save(Choice::Embedded(choose()), false).is_err());
    assert_eq!(profile.read("connection.json").unwrap(), b"{ not json");
    assert_eq!(profile.read("embedded-network.json").unwrap(), b"{}");

    recovery.save(Choice::Embedded(choose()), true).unwrap();
    assert_eq!(profile.settings()["api_url"], API);
    let backups: Vec<String> = profile
        .names()
        .into_iter()
        .filter(|name| name.contains(".backup-"))
        .collect();
    assert_eq!(backups.len(), 1, "{backups:?}");
    assert!(backups[0].starts_with("connection.json.backup-"));
    assert_eq!(profile.read(&backups[0]).unwrap(), b"{ not json");
}
