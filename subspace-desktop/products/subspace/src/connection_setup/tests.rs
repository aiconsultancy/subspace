use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, TestAppContext, px, size};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

use super::{HEIGHT, Recovery, Setup, WIDTH};

const INVITE: &str = "spair1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

#[gpui_kit::test]
fn a_device_invite_saves_only_after_confirmation(cx: &mut TestAppContext) {
    let profile = tempfile::tempdir().unwrap();
    let invite = fixture_invite(profile.path());
    let recovery = Recovery::fixture(profile.path()).unwrap();
    cx.update(gpui_kit::init);
    let window = cx.open_window(size(px(WIDTH), px(HEIGHT)), |window, cx| {
        Setup::new(recovery, refused_restart, window, cx)
    });
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("save-setup").disabled(), Some(true));
        assert_eq!(
            window.find("choose-setup-invite").label(),
            Some("Choose device invite…")
        );
        window.click("choose-setup-invite", cx);
    })
    .unwrap();
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|_| Some(vec![invite]));
    cx.run_until_parked();
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        assert_ne!(window.find("save-setup").disabled(), Some(true));
        window.click("setup-system", cx);
    })
    .unwrap();
    cx.run_until_parked();
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("save-setup").disabled(), Some(true));
        assert_eq!(
            window.find("choose-setup-invite").label(),
            Some("Choose sign-in invite…")
        );
        window.click("choose-setup-invite", cx);
    })
    .unwrap();
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|_| None);
    cx.run_until_parked();
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(window.find("save-setup").disabled(), Some(true));
        assert!(!profile.path().join("embedded-network.json").exists());
        window.click("setup-embedded", cx);
        window.render_frame(cx);
        window.click("save-setup", cx);
    })
    .unwrap();
    cx.run_until_parked();
    assert_eq!(
        read_settings(profile.path())["api_url"],
        "https://api.example.test"
    );
    assert!(profile.path().join("embedded-network.json").is_file());
    assert!(!profile.path().join("paired-device.json").exists());
}

#[gpui_kit::test]
fn keyboard_can_select_the_network_route_and_save_its_invite(cx: &mut TestAppContext) {
    let profile = tempfile::tempdir().unwrap();
    let recovery = Recovery::fixture(profile.path()).unwrap();
    let invite = profile.path().join("downloaded-sign-in");
    std::fs::write(&invite, INVITE).unwrap();
    cx.update(gpui_kit::init);
    let window = cx.open_window(size(px(WIDTH), px(HEIGHT)), |window, cx| {
        let setup = cx.new(|cx| Setup::new(recovery, refused_restart, window, cx));
        gpui_kit::base::Root::new(setup, window, cx)
    });
    cx.simulate_keystrokes(window.into(), "tab down");
    cx.run_until_parked();
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(
            window.find("choose-setup-invite").label(),
            Some("Choose sign-in invite…"),
        );
        window.press("tab", cx);
        window.press("tab", cx);
        assert_eq!(window.find("choose-setup-invite").focused(), Some(true));
        window.press("enter", cx);
    })
    .unwrap();
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|_| Some(vec![invite]));
    cx.run_until_parked();
    cx.update_window(window.into(), |_, window, cx| {
        for _ in 0..3 {
            window.press("tab", cx);
        }
        assert_eq!(window.find("save-setup").focused(), Some(true));
        window.press("enter", cx);
    })
    .unwrap();
    cx.run_until_parked();
    assert_eq!(read_settings(profile.path())["pairing_transport"], "system");
    let saved = std::fs::read(profile.path().join("device-invite")).unwrap();
    let saved: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(
        saved,
        json!({ "origin": "https://api.example.com", "code": INVITE })
    );
    assert!(!profile.path().join("embedded-network.json").exists());
}

#[gpui_kit::test]
fn a_pinned_address_can_repair_the_profile_without_a_new_invite(cx: &mut TestAppContext) {
    const API: &str = "https://api.example.com";
    let profile = tempfile::tempdir().unwrap();
    let path = profile.path();
    std::fs::write(
        path.join("connection.json"),
        r#"{"api_url":false,"pairing_transport":"system"}"#,
    )
    .unwrap();
    crate::pairing::save_fixture_identity(path, &url::Url::parse(API).unwrap()).unwrap();
    let recovery = Recovery::fixture_with_pinned_address(path, API).unwrap();
    cx.update(gpui_kit::init);
    let window = cx.open_window(size(px(WIDTH), px(HEIGHT)), |window, cx| {
        Setup::new(recovery, refused_restart, window, cx)
    });
    cx.run_until_parked();
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("choose-setup-invite").is_none());
        assert_ne!(window.find("save-setup").disabled(), Some(true));
        window.click("save-setup", cx);
    })
    .unwrap();
    cx.run_until_parked();
    assert_eq!(read_settings(path)["api_url"], API);
    assert!(!path.join("device-invite").exists());
}

#[gpui_kit::test]
fn copy_details_keeps_the_reported_failure(cx: &mut TestAppContext) {
    const CAUSE: &str = "The network enrolment key must be a private file.";
    let profile = tempfile::tempdir().unwrap();
    let mut recovery = Recovery::fixture(profile.path()).unwrap();
    recovery.diagnostic = Some(CAUSE.into());
    cx.update(gpui_kit::init);
    let window = cx.open_window(size(px(WIDTH), px(HEIGHT)), |window, cx| {
        Setup::new(recovery, refused_restart, window, cx)
    });
    cx.update_window(window.into(), |_, window, cx| {
        window.render_frame(cx);
        window.click("copy-setup-details", cx);
    })
    .unwrap();
    let clipboard = cx.update(|cx| cx.read_from_clipboard().and_then(|item| item.text()));
    assert!(clipboard.unwrap().contains(CAUSE));
}

fn refused_restart() -> Result<(), String> {
    Err("Test window does not start a new app.".into())
}

fn read_settings(profile: &Path) -> Value {
    let settings = std::fs::read(profile.join("connection.json")).unwrap();
    serde_json::from_slice(&settings).unwrap()
}

fn fixture_invite(profile: &Path) -> PathBuf {
    let invite = profile.join("downloaded-invite.json");
    std::fs::write(
        &invite,
        json!({
            "version": 1,
            "api_url": "https://api.example.test",
            "network": {
                "control_url": "https://headscale.example.test",
                "api_address": "192.0.2.8",
                "irc_host": "irc.example.test",
                "irc_port": 6697,
                "irc_address": "192.0.2.9"
            },
            "headscale_key": "fictional-setup-test",
            "device_invite": INVITE,
        })
        .to_string(),
    )
    .unwrap();
    invite
}
