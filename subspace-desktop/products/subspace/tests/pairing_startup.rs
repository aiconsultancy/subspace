use std::fs;
use std::path::Path;
use std::process::Command;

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
