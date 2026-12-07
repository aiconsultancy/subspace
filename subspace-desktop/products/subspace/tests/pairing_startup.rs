use std::fs;
use std::path::Path;
use std::process::Command;

use serde_json::json;

fn startup_failure(profile: &Path) -> String {
    let output = Command::new(env!("CARGO_BIN_EXE_subspace"))
        .arg("--check-local-demo")
        .env("SUBSPACE_DESKTOP_DIR", profile)
        .env("SUBSPACE_API_URL", "https://api.example.test")
        .env("SUBSPACE_IDENTITY_PROVIDER", "pairing")
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    String::from_utf8(output.stderr).unwrap()
}

#[test]
fn a_fresh_paired_install_names_the_missing_network_profile() {
    let profile = tempfile::tempdir().unwrap();
    let message = startup_failure(profile.path());
    assert!(
        message.contains("Missing Headscale profile: embedded-network.json"),
        "{message}"
    );
    assert!(message.contains("--import-enrolment"), "{message}");
    assert!(!message.contains("Correct or remove"), "{message}");
}

#[test]
fn a_system_network_profile_reaches_pairing_without_starting_headscale() {
    let profile = tempfile::tempdir().unwrap();
    fs::write(
        profile.path().join("connection.json"),
        r#"{"pairing_transport":"system"}"#,
    )
    .unwrap();
    fs::write(profile.path().join("embedded-network.json"), "{").unwrap();
    let message = startup_failure(profile.path());
    assert!(message.contains("No sign-in invite was found"), "{message}");
    assert!(message.contains("device-invite"), "{message}");
}

#[test]
fn an_invalid_headscale_profile_does_not_fall_back_to_system_routing() {
    let profile = tempfile::tempdir().unwrap();
    fs::write(profile.path().join("embedded-network.json"), "{").unwrap();
    let message = startup_failure(profile.path());
    assert!(
        message.contains("Invalid embedded network settings"),
        "{message}"
    );
}

#[test]
fn a_missing_sign_in_invite_creates_no_device_identity() {
    let profile = tempfile::tempdir().unwrap();
    fs::write(
        profile.path().join("connection.json"),
        r#"{"pairing_transport":"system"}"#,
    )
    .unwrap();
    let message = startup_failure(profile.path());
    assert!(message.contains("No sign-in invite was found"), "{message}");
    assert!(!profile.path().join("paired-device.json").exists());
}

#[test]
fn an_unreadable_device_identity_is_left_unchanged() {
    let profile = tempfile::tempdir().unwrap();
    fs::write(
        profile.path().join("connection.json"),
        r#"{"pairing_transport":"system"}"#,
    )
    .unwrap();
    let identity = profile.path().join("paired-device.json");
    fs::write(&identity, "{").unwrap();
    let message = startup_failure(profile.path());
    assert!(message.contains("cannot be read"), "{message}");
    assert_eq!(fs::read_to_string(&identity).unwrap(), "{");
}

#[cfg(unix)]
#[test]
fn a_saved_invite_cannot_be_used_after_the_api_override_changes() {
    use std::os::unix::fs::PermissionsExt as _;

    let profile = tempfile::tempdir().unwrap();
    let path = profile.path();
    fs::write(
        path.join("connection.json"),
        r#"{"pairing_transport":"system"}"#,
    )
    .unwrap();
    let invite = path.join("device-invite");
    let original = json!({
        "origin": "https://previous.example.test",
        "code": format!("spair1.{}", "A".repeat(64)),
    })
    .to_string();
    fs::write(&invite, &original).unwrap();
    fs::set_permissions(&invite, fs::Permissions::from_mode(0o600)).unwrap();

    let message = startup_failure(path);
    assert!(
        message.contains("invite is for a different Subspace API"),
        "{message}"
    );
    assert_eq!(fs::read_to_string(&invite).unwrap(), original);
    assert!(!path.join("paired-device.json").exists());
}

#[test]
fn startup_uses_the_previous_route_after_an_interrupted_save() {
    let profile = tempfile::tempdir().unwrap();
    let path = profile.path();
    let connection = path.join("connection.json");
    let original = r#"{"pairing_transport":"embedded"}"#;
    fs::write(path.join("connection.json.backup-1"), original).unwrap();
    fs::write(&connection, r#"{"pairing_transport":"system"}"#).unwrap();
    let journal = path.join("connection-setup.json");
    fs::write(
        &journal,
        json!({
            "version": 1,
            "committed": false,
            "files": [{
                "name": "connection.json",
                "backup": "connection.json.backup-1",
                "keep": false,
                "sha256": "151e52600b21baea789988d7cdedc79c26bddeb2027ec2dab016ff8e0f34c721"
            }]
        })
        .to_string(),
    )
    .unwrap();

    let message = startup_failure(path);
    assert!(message.contains("Missing Headscale profile"), "{message}");
    assert_eq!(fs::read_to_string(&connection).unwrap(), original);
    assert!(!journal.exists());
    assert!(!path.join("paired-device.json").exists());
}
