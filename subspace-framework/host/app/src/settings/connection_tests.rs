//! Characterization of the shared connection editor before board dispatch moves.

mod fixture;

use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use subspace_core::settings::{SettingsFile, TokenEdit};

use fixture::{control_ids, open, rendered, show, show_account};

use super::form::GITHUB_TOKEN;

const FORMS: &[(&str, &[&str])] = &[
    (
        "actions",
        &["GitHub account, no account chosen", "Repositories"],
    ),
    (
        "github-copilot-agents",
        &["GitHub account, no account chosen", "Repositories"],
    ),
    ("terminal", &[]),
];

/// The favourite repositories list, after the one GitHub line.
const REPOSITORIES_FIELD: usize = 1;

#[gpui_kit::test]
fn connection_forms_keep_control_labels_order_alignment_and_shared_repositories(
    cx: &mut TestAppContext,
) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), false, cx);
    let identity = settings
        .read_with(cx, |settings, _| settings.form.repos.entity_id())
        .unwrap();
    for (board, labels) in FORMS {
        show(settings, board, cx);
        let ids = control_ids(settings, board, cx);
        rendered(settings, cx, |window, _| {
            let bounds: Vec<_> = ids
                .iter()
                .zip(*labels)
                .map(|(id, label)| {
                    let control = window.find(id.clone());
                    assert_eq!(control.label(), Some(*label));
                    control.bounds()
                })
                .collect();
            for pair in bounds.windows(2) {
                assert!(pair[0].bottom() <= pair[1].top(), "{board}: ordered rows");
                assert_eq!(pair[0].left(), pair[1].left(), "{board}: aligned controls");
                assert_eq!(pair[0].right(), pair[1].right(), "{board}: equal widths");
            }
            assert_eq!(
                window.try_find("settings-repositories").is_some(),
                matches!(*board, "actions" | "github-copilot-agents")
            );
            // The token is on Application › Account, never on a Space page.
            assert!(window.try_find("secret-input").is_none());
        });
        assert_eq!(
            settings
                .read_with(cx, |settings, _| settings.form.repos.entity_id())
                .unwrap(),
            identity
        );
    }
}

#[gpui_kit::test]
fn the_service_token_starts_empty_blank_save_retains_and_clear_is_private(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), true, cx);
    settings
        .update(cx, |settings, window, cx| {
            for token in &settings.form.tokens {
                assert!(token.input.read(cx).value().is_empty());
                assert!(matches!(token.edit(cx), TokenEdit::Keep));
            }
            assert!(!settings.save(window, cx).unwrap());
        })
        .unwrap();
    let path = root.path().join("config.json");
    assert!(SettingsFile::open(&path).unwrap().token_present("github"));
    settings
        .update(cx, |settings, _, cx| {
            settings
                .form
                .set_board_enabled("github-copilot-agents", true);
            cx.notify();
        })
        .unwrap();
    show_account(settings, cx);
    rendered(settings, cx, |window, cx| {
        window
            .within(("saved-token", GITHUB_TOKEN))
            .click("clear-saved-token", cx);
    });
    settings
        .update(cx, |settings, window, cx| {
            assert!(
                settings.save(window, cx).unwrap(),
                "service edits need restart"
            );
            let token = &settings.form.tokens[GITHUB_TOKEN];
            assert!(token.input.read(cx).value().is_empty());
            assert!(!token.clear);
        })
        .unwrap();
    assert!(!SettingsFile::open(&path).unwrap().token_present("github"));
    let state = std::fs::read_to_string(root.path().join("state.json")).unwrap();
    assert!(!state.contains("test-only-nonworking"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[gpui_kit::test]
fn disabled_connection_pages_block_their_fields_but_still_go_to_account(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), true, cx);
    for board in ["actions", "github-copilot-agents"] {
        settings
            .update(cx, |settings, _, cx| {
                settings.form.set_board_enabled(board, false);
                cx.notify();
            })
            .unwrap();
        show(settings, board, cx);
        let target = control_ids(settings, board, cx)[REPOSITORIES_FIELD].clone();
        rendered(settings, cx, |window, cx| {
            assert!(window.find("settings-board-off").visible());
            assert!(window.try_find("secret-input").is_none());
            window.click(target, cx);
            window.input("test-only-blocked", cx);
            // GitHub is not this Space's to lock: the way to Account stays open.
            window.click("settings-github-open-account", cx);
        });
        cx.run_until_parked();
        settings
            .read_with(cx, |settings, cx| {
                assert_eq!(settings.page, crate::settings::SettingsPage::Account);
                let token = &settings.form.tokens[GITHUB_TOKEN];
                assert!(!token.clear);
                assert!(token.input.read(cx).value().is_empty());
                assert_eq!(settings.form.repos.read(cx).favourites(), ["owner/repo"]);
            })
            .unwrap();
    }
}

#[gpui_kit::test]
fn cancel_discards_connection_edits_and_replacement_save_requires_restart(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), true, cx);
    let path = root.path().join("config.json");
    let original = std::fs::read(&path).unwrap();
    settings
        .update(cx, |settings, window, cx| {
            settings
                .form
                .repos
                .update(cx, |list, cx| list.toggle("owner/changed", cx));
            settings.toggle_clear(GITHUB_TOKEN, window, cx);
            settings.form.tokens[GITHUB_TOKEN]
                .input
                .update(cx, |input, cx| {
                    input.set_value("test-only-nonworking-replacement", window, cx)
                });
            assert!(settings.has_unsaved_changes(cx));
            assert!(settings.restart_required(cx));
            settings.restore_preview(window, cx).unwrap();
            window.remove_window();
        })
        .unwrap();
    assert_eq!(std::fs::read(&path).unwrap(), original);
    let reopened = open(root.path(), true, cx);
    reopened
        .update(cx, |settings, window, cx| {
            settings.toggle_clear(GITHUB_TOKEN, window, cx);
            settings.form.tokens[GITHUB_TOKEN]
                .input
                .update(cx, |input, cx| {
                    input.set_value("test-only-nonworking-replacement", window, cx)
                });
            assert!(settings.save(window, cx).unwrap());
            assert!(
                settings.form.tokens[GITHUB_TOKEN]
                    .input
                    .read(cx)
                    .value()
                    .is_empty()
            );
            assert!(!settings.has_unsaved_changes(cx));
        })
        .unwrap();
    let config = subspace_core::config::load(&path).0;
    assert_eq!(
        config.github.token.unwrap().expose(),
        "test-only-nonworking-replacement"
    );
    assert!(
        !std::fs::read_to_string(root.path().join("state.json"))
            .unwrap()
            .contains("test-only-nonworking")
    );
}

#[gpui_kit::test]
fn account_holds_github_for_the_spaces_and_keeps_the_token_under_advanced(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), false, cx);
    rendered(settings, cx, |window, _| {
        // The Spaces use GitHub, so Account is listed with no account provider.
        assert!(window.find("settings-app:account").visible());
    });
    show_account(settings, cx);
    rendered(settings, cx, |window, cx| {
        assert!(window.find("settings-github").visible());
        assert!(window.find("settings-github-accounts").visible());
        assert_eq!(
            window.find("settings-github-account").label(),
            Some("GitHub account")
        );
        // With no saved token, Advanced starts closed.
        assert!(window.try_find("secret-input").is_none());
        window.click("settings-github-advanced", cx);
    });
    rendered(settings, cx, |window, _| {
        assert!(
            window
                .within(("saved-token", GITHUB_TOKEN))
                .find("secret-input")
                .visible()
        );
    });
    settings
        .read_with(cx, |settings, cx| {
            assert!(!settings.has_unsaved_changes(cx))
        })
        .unwrap();
}
