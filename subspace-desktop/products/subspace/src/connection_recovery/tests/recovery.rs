//! Which failures the window fixes, and what saving a choice writes.
use std::fs;

use serde_json::{Value, json};
use url::Url;

use super::{API, CODE, HEADSCALE_KEY, Profile, bundle, pairing, pairing_failure, pinned};
use crate::connection::PairingTransport;
use crate::connection_recovery::{Choice, Environment, Recovery};
use crate::launch::{Failure, PairingProblem};

fn system(address: &str, invite: Option<std::path::PathBuf>) -> Choice {
    Choice::System {
        address: address.into(),
        invite,
    }
}

#[test]
fn a_missing_network_takes_a_device_invite_without_creating_an_identity() {
    let profile = Profile::new();
    let recovery = Recovery::fixture(&profile.path).unwrap();
    assert_eq!(recovery.transport, PairingTransport::Embedded);
    assert_eq!(recovery.address, API);
    assert_eq!(recovery.profile, profile.path);
    assert_eq!(recovery.address_source(), None);
    assert!(!recovery.malformed);
    assert!(!recovery.message.contains("--import"));
    let invite = recovery
        .read_device_invite(&profile.device_invite(API))
        .unwrap();
    assert_eq!(invite.address(), API);
    let shown = format!("{invite:?} {recovery:?}");
    assert!(
        !shown.contains(CODE) && !shown.contains(HEADSCALE_KEY),
        "{shown}"
    );

    recovery.save(Choice::Embedded(invite), false).unwrap();
    let stored: Value = serde_json::from_slice(&profile.read("device-invite").unwrap()).unwrap();
    assert_eq!(stored, json!({ "origin": API, "code": CODE }));
    assert_eq!(
        profile.read("embedded-network.key").unwrap(),
        format!("{HEADSCALE_KEY}\n").as_bytes()
    );
    let network: Value =
        serde_json::from_slice(&profile.read("embedded-network.json").unwrap()).unwrap();
    assert_eq!(network["owner_invite_file"], "device-invite");
    assert_eq!(profile.settings(), json!({ "api_url": API }));
    assert!(profile.read("paired-device.json").is_none());
    #[cfg(unix)]
    for name in ["device-invite", "embedded-network.key", "connection.json"] {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = fs::metadata(profile.path.join(name))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o077, 0, "{name}");
    }
}

#[test]
fn an_unreadable_identity_blocks_setup_and_stays_unchanged() {
    let profile = Profile::new();
    fs::write(profile.path.join("paired-device.json"), "{").unwrap();
    let failure = pairing_failure(&profile, PairingProblem::UnreadableIdentity);
    assert!(profile.recovery(&failure, pairing()).is_none());

    let failure = pairing_failure(&profile, PairingProblem::MissingInvite);
    let recovery = profile.recovery(&failure, pairing()).unwrap();
    assert!(recovery.requires_sign_in_invite(API).is_err());
    let saved = recovery.save(system(API, Some(profile.source("sign-in", CODE))), false);
    assert!(saved.unwrap_err().contains("cannot be read"));
    assert_eq!(profile.read("paired-device.json").unwrap(), b"{");
    assert_eq!(profile.names(), ["paired-device.json"]);
}

#[test]
fn an_identity_for_the_origin_needs_no_sign_in_invite() {
    let profile = Profile::new();
    crate::pairing::save_fixture_identity(&profile.path, &Url::parse(API).unwrap()).unwrap();
    let failure = pairing_failure(&profile, PairingProblem::Unreachable);
    let recovery = profile.recovery(&failure, pairing()).unwrap();
    assert!(!recovery.requires_sign_in_invite(API).unwrap());
    assert!(
        recovery
            .requires_sign_in_invite("https://other.example.com")
            .unwrap()
    );
    assert!(
        recovery
            .requires_sign_in_invite("http://api.example.com")
            .is_err()
    );
    let identities = profile.read("paired-device.json").unwrap();
    recovery.save(system(API, None), false).unwrap();
    assert_eq!(profile.read("paired-device.json").unwrap(), identities);
    assert!(profile.read("device-invite").is_none());
    assert_eq!(profile.settings()["pairing_transport"], "system");

    let recovery = profile.recovery(&failure, pairing()).unwrap();
    let elsewhere = recovery.save(system("https://other.example.com", None), false);
    assert!(elsewhere.unwrap_err().contains("sign-in invite"));
}

#[test]
fn a_bad_address_is_corrected_keeping_the_other_settings() {
    let profile = Profile::new();
    let original = r#"{"api_url": "http://api.example.com", "identity_provider": "pairing",
        "workos_redirect_port": 8787}"#;
    fs::write(profile.connection(), original).unwrap();
    let failure = Failure::File(profile.connection(), "fixture".into());
    let recovery = profile.recovery(&failure, Environment::default()).unwrap();
    assert_eq!(recovery.address, "http://api.example.com");
    assert!(!recovery.malformed);
    let invite = profile.source("sign-in", &format!("{CODE}\n"));
    recovery
        .save(system(&format!(" {API} "), Some(invite)), false)
        .unwrap();
    assert_eq!(
        profile.settings(),
        json!({
            "api_url": API, "identity_provider": "pairing",
            "workos_redirect_port": 8787, "pairing_transport": "system",
        })
    );
    assert_eq!(profile.names(), ["connection.json", "device-invite"]);

    // Another provider's settings are not the window's to fix.
    fs::write(
        profile.connection(),
        r#"{"api_url": "http://api.example.com", "identity_provider": "workos"}"#,
    )
    .unwrap();
    assert!(profile.recovery(&failure, Environment::default()).is_none());
}

#[test]
fn problems_outside_the_window_s_settings_are_not_offered_as_edits() {
    let profile = Profile::new();
    let failure = Failure::File(profile.connection(), "fixture".into());
    for original in [
        r#"{"api_url": 3, "workos_redirect_port": true, "identity_provider": "pairing"}"#,
        r#"{"apiUrl": "https://api.example.com", "identity_provider": "pairing"}"#,
        r#"{"api_backend": "nett", "identity_provider": "pairing"}"#,
    ] {
        fs::write(profile.connection(), original).unwrap();
        assert!(
            profile.recovery(&failure, pairing()).is_none(),
            "{original}"
        );
    }
}

#[test]
fn a_pinned_address_refuses_an_invite_for_another_api() {
    let profile = Profile::new();
    let failure = Failure::MissingPairingNetwork(profile.path.clone());
    let recovery = profile.recovery(&failure, pinned(API)).unwrap();
    assert_eq!(recovery.address, API);
    assert!(
        recovery
            .address_source()
            .unwrap()
            .contains("SUBSPACE_API_URL")
    );
    let other = profile.device_invite("https://other.example.com");
    let refused = recovery.read_device_invite(&other).unwrap_err();
    assert!(
        refused.contains("other.example.com") && !refused.contains(CODE),
        "{refused}"
    );
    let moved = recovery.save(
        system(
            "https://other.example.com",
            Some(profile.source("sign-in", CODE)),
        ),
        false,
    );
    assert!(moved.is_err());
    assert!(profile.names().is_empty());

    let invite = recovery
        .read_device_invite(&profile.device_invite(API))
        .unwrap();
    recovery.save(Choice::Embedded(invite), false).unwrap();
    assert!(profile.settings().get("api_url").is_none());
    // A wrong pinned address is the variable's, not the window's.
    let failure = pairing_failure(&profile, PairingProblem::Address);
    assert!(
        profile
            .recovery(&failure, pinned("http://api.example.com"))
            .is_none()
    );
}

#[test]
fn each_route_refuses_the_other_route_s_invite_without_showing_it() {
    let profile = Profile::new();
    let failure = pairing_failure(&profile, PairingProblem::InvalidInvite);
    let recovery = profile.recovery(&failure, pairing()).unwrap();
    let sign_in = profile.source("sign-in", CODE);
    let error = recovery.read_device_invite(&sign_in).unwrap_err();
    assert!(error.contains("existing private network") && !error.contains(CODE));
    let device = profile.device_invite(API);
    let error = recovery.save(system(API, Some(device)), false).unwrap_err();
    assert!(
        error.contains("Import device invite") && !error.contains(CODE),
        "{error}"
    );
    for text in ["spair1.short", "{}", ""] {
        let invite = profile.source("bad", text);
        assert!(recovery.read_device_invite(&invite).is_err());
        assert!(
            recovery.save(system(API, Some(invite)), false).is_err(),
            "{text}"
        );
    }
    assert!(profile.names().is_empty());
}

#[test]
fn a_device_invite_with_invalid_irc_routing_is_rejected_before_saving() {
    let profile = Profile::new();
    let recovery = Recovery::fixture(&profile.path).unwrap();
    let mut invite: Value = serde_json::from_str(&bundle(API)).unwrap();
    invite["network"]["irc_port"] = json!(0);
    let source = profile.source("invalid-route.json", &invite.to_string());
    assert!(recovery.read_device_invite(&source).is_err());
    assert!(profile.names().is_empty());
}

#[test]
fn a_failed_headscale_start_offers_setup_on_a_paired_profile() {
    let profile = Profile::new();
    let path = profile.path.join("embedded-network.json");
    let failure = Failure::HeadscaleStartup(path, "Could not join the network".into());
    let recovery = profile.recovery(&failure, pinned(API)).unwrap();
    assert_eq!(
        recovery.diagnostic.as_deref(),
        Some("Could not join the network")
    );
    assert!(profile.recovery(&failure, Environment::default()).is_none());
}

#[cfg(unix)]
#[test]
fn links_in_the_profile_are_refused_and_left_alone() {
    let profile = Profile::new();
    let target = profile.source("elsewhere", "outside");
    std::os::unix::fs::symlink(&target, profile.path.join("device-invite")).unwrap();
    let failure = pairing_failure(&profile, PairingProblem::MissingInvite);
    let recovery = profile.recovery(&failure, pairing()).unwrap();
    let saved = recovery.save(system(API, Some(profile.source("sign-in", CODE))), false);
    assert!(saved.unwrap_err().contains("not an ordinary file"));
    assert_eq!(fs::read(&target).unwrap(), b"outside");
    assert!(profile.path.join("device-invite").is_symlink());
    assert!(profile.read("connection.json").is_none());

    std::os::unix::fs::symlink(&target, profile.connection()).unwrap();
    let failure = Failure::File(profile.connection(), "fixture".into());
    assert!(profile.recovery(&failure, pairing()).is_none());
    let failure = pairing_failure(&profile, PairingProblem::MissingInvite);
    assert!(profile.recovery(&failure, pairing()).is_none());
}

#[test]
fn conditions_without_a_local_fix_offer_none() {
    let profile = Profile::new();
    for failure in [
        Failure::Environment("fixture".into()),
        Failure::File(profile.path.join("fleet-sites.json"), "fixture".into()),
        pairing_failure(&profile, PairingProblem::Other),
    ] {
        assert!(
            profile.recovery(&failure, pairing()).is_none(),
            "{failure:?}"
        );
    }
}
