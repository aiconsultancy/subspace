use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AnyWindowHandle, AppContext as _, Entity, TestAppContext, VisualTestContext};
use subspace_dashboard::prefs;
use subspace_update::{Installed, UpdateProgress};

use super::updates::{Found, ReleaseInfo, UpdateEvent, UpdateState};
use super::{SubspaceApp, panel};
use crate::app::toolbar::tests::status::rooted_fixture;
use crate::settings::CONFIRM_QUIT_KEY;

fn open(cx: &mut TestAppContext) -> (tempfile::TempDir, AnyWindowHandle, Entity<SubspaceApp>) {
    let root = tempfile::tempdir().unwrap();
    let (window, app) = rooted_fixture(cx, root.path(), 1600., false);
    cx.update_window(window, |_, window, cx| {
        prefs::set(cx, CONFIRM_QUIT_KEY, "false");
        window.activate_window();
    })
    .unwrap();
    cx.run_until_parked();
    (root, window, app)
}

fn release() -> ReleaseInfo {
    ReleaseInfo {
        version: "1.2.0".into(),
        html_url: "https://example.test/releases/1.2.0".into(),
    }
}

fn click_notice(
    message: &str,
    action: &str,
    window: AnyWindowHandle,
    app: &Entity<SubspaceApp>,
    cx: &mut TestAppContext,
) {
    let id = app.read_with(cx, |app, _| {
        app.toasts
            .iter()
            .find(|shown| shown.toast.text.as_ref() == message)
            .expect("update notice")
            .id
    });
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        let id = ("toast-link", id);
        assert_eq!(window.find(id).label(), Some(action));
        window.click(id, cx);
    })
    .unwrap();
    cx.run_until_parked();
}

fn complete(cx: &mut TestAppContext) {
    cx.update(|cx| {
        panel(cx).unwrap().update(cx, |panel, cx| {
            panel.state = UpdateState::Installing(release());
            panel.apply(
                UpdateEvent::InstallResult(Ok(Installed {
                    previous_version: "1.0.0".into(),
                    version: "1.2.0".into(),
                    path: std::path::PathBuf::new(),
                })),
                cx,
            );
        });
    });
    cx.run_until_parked();
}

#[gpui_kit::test]
fn checks_offer_an_install_action_and_old_offers_disappear(cx: &mut TestAppContext) {
    let (_root, window, app) = open(cx);
    cx.update(|cx| {
        panel(cx).unwrap().update(cx, |panel, cx| {
            panel.apply(UpdateEvent::CheckRequested, cx);
            panel.apply(UpdateEvent::CheckResult(Ok(Found::Newer(release()))), cx);
        });
    });
    cx.run_until_parked();
    let id = app.read_with(cx, |app, _| app.toasts.last().unwrap().id);
    cx.update_window(window, |_, window, cx| {
        window.render_frame(cx);
        assert_eq!(
            window.find(("toast-link", id)).label(),
            Some("Install update")
        );
        panel(cx).unwrap().update(cx, |panel, cx| {
            panel.apply(UpdateEvent::InstallRequested, cx);
        });
    })
    .unwrap();
    cx.run_until_parked();
    assert!(app.read_with(cx, |app, _| app.toasts.iter().all(|toast| toast.id != id)));
    assert!(
        cx.pending_prompt().is_none(),
        "installation must finish first"
    );
}

#[gpui_kit::test]
fn an_installed_update_prompts_and_later_keeps_a_restart_action(cx: &mut TestAppContext) {
    let (_root, window, app) = open(cx);
    let mut restarted = cx.expect_restart();
    complete(cx);
    assert_eq!(cx.pending_prompt().unwrap().0, "Update installed");
    cx.simulate_prompt_answer("Later");
    cx.run_until_parked();
    assert!(restarted.try_recv().unwrap().is_none());

    click_notice(
        "Version 1.2.0 installed. Restart to finish updating.",
        "Restart",
        window,
        &app,
        cx,
    );
    assert!(restarted.try_recv().unwrap().is_some());
}

#[gpui_kit::test]
fn a_new_window_keeps_the_restart_action_without_repeating_the_prompt(cx: &mut TestAppContext) {
    let (_root, _window, _app) = open(cx);
    complete(cx);
    cx.simulate_prompt_answer("Later");
    cx.run_until_parked();
    let another = cx.add_window(|window, cx| SubspaceApp::new(Vec::new(), window, cx));
    another
        .update(cx, |app, _, _| {
            assert!(app.toasts.iter().any(|shown| {
                shown.toast.text.as_ref() == "Version 1.2.0 installed. Restart to finish updating."
            }));
        })
        .unwrap();
    assert!(cx.pending_prompt().is_none());
}

#[gpui_kit::test]
fn restart_now_uses_the_platform_restart(cx: &mut TestAppContext) {
    let (_root, _window, _app) = open(cx);
    let mut restarted = cx.expect_restart();
    complete(cx);
    cx.simulate_prompt_answer("Restart now");
    cx.run_until_parked();
    assert!(restarted.try_recv().unwrap().is_some());
}

#[gpui_kit::test]
fn updating_byte_counts_keep_the_download_row_at_one_height(cx: &mut TestAppContext) {
    let (panel, cx) = super::runtime_tests::mount(cx);
    panel.update(cx, |panel, _| {
        panel.state = UpdateState::Installing(ReleaseInfo {
            version: "1.2.0".into(),
            html_url: String::new(),
        });
    });
    cx.update(|window, _| {
        window.resize(gpui_kit::size(gpui_kit::px(405.), gpui_kit::px(450.)));
    });
    let measure = |received, cx: &mut VisualTestContext| {
        panel.update(cx, |panel, cx| {
            panel.apply_progress(
                UpdateProgress::Downloading {
                    received,
                    total: Some(107_374_182),
                },
                cx,
            );
        });
        super::runtime_tests::settle(cx);
        cx.update(|window, _| {
            assert!(window.try_find("check-for-updates").is_none());
            (
                window.find("update-status").bounds().size.height,
                window.find("update-download-progress").bounds().top(),
            )
        })
    };
    assert_eq!(
        measure(9_437_184, cx),
        measure(104_857_600, cx),
        "download bytes cannot move the progress bar or change the height"
    );
}
