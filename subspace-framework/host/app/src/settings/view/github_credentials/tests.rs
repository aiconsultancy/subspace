mod fixture;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{TestAppContext, Window, WindowHandle};
use subspace_core::credentials::GITHUB_ACCOUNT_KEY;
use subspace_core::settings::{SettingsFile, TokenEdit};
use subspace_dashboard::prefs;

use crate::settings::{Settings, SettingsPage, form::GITHUB_TOKEN};
use fixture::{
    INITIAL, OTHER, REPLACEMENT, identities, navigate, open, open_with_token, page, rendered,
};

/// The Account page's GitHub draft: the account select and the masked saved
/// token under Advanced, open because a token is saved.
fn assert_account_controls(window: &mut Window) {
    assert_eq!(
        window.find("settings-github-account").label(),
        Some("GitHub account")
    );
    assert_eq!(
        window.find("settings-github-advanced").label(),
        Some("Advanced")
    );
    assert!(
        window
            .within(("saved-token", GITHUB_TOKEN))
            .find("saved-token-state")
            .visible()
    );
    assert_eq!(
        window
            .within(("saved-token", GITHUB_TOKEN))
            .find("secret-input")
            .value(),
        None
    );
}

/// A Space or extension page's one GitHub line: the active account and Go
/// to Account, with no account select or token of its own.
fn assert_summary(window: &mut Window, label: &str, repositories: bool) {
    assert_eq!(window.find("settings-github-summary").label(), Some(label));
    assert!(window.find("settings-github-open-account").visible());
    assert!(window.try_find("settings-github-account").is_none());
    assert!(window.try_find("secret-input").is_none());
    assert_eq!(
        window.try_find("settings-repositories").is_some(),
        repositories
    );
}

#[gpui_kit::test]
fn space_pages_show_the_saved_token_override_and_open_the_one_account_draft(
    cx: &mut TestAppContext,
) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), cx);
    let original = identities(settings, cx);
    for destination in [
        "board:github",
        "board:actions",
        "board:github-copilot-agents",
        "extension:fixture-import",
    ] {
        navigate(settings, destination, cx);
        rendered(settings, cx, |window, _| {
            assert_summary(
                window,
                "GitHub uses a saved token",
                destination.starts_with("board:"),
            )
        });
        rendered(settings, cx, |window, cx| {
            window.click("settings-github-open-account", cx)
        });
        cx.run_until_parked();
        assert_eq!(page(settings, cx), SettingsPage::Account);
        rendered(settings, cx, |window, _| assert_account_controls(window));
        assert_eq!(identities(settings, cx), original);
        settings
            .read_with(cx, |settings, cx| {
                assert!(
                    settings.form.tokens[GITHUB_TOKEN]
                        .input
                        .read(cx)
                        .value()
                        .is_empty()
                );
            })
            .unwrap();
    }
    navigate(settings, "extension:fixture-import", cx);
    rendered(settings, cx, |window, _| {
        assert!(window.find("fixture-extension-view").visible())
    });
    navigate(settings, "extension:fixture-plain", cx);
    rendered(settings, cx, |window, _| {
        assert!(window.find("fixture-extension-view").visible());
        assert!(window.try_find("settings-github-summary").is_none());
        assert!(window.try_find("settings-repositories").is_none());
    });
}

fn choose_other(settings: WindowHandle<Settings>, cx: &mut TestAppContext) {
    rendered(settings, cx, |window, cx| {
        window.click("settings-github-account", cx)
    });
    cx.run_until_parked();
    rendered(settings, cx, |window, cx| {
        window.press("down", cx);
        window.press("enter", cx);
    });
    cx.run_until_parked();
}

#[gpui_kit::test]
fn account_selection_restores_focus_and_every_space_follows_the_draft_until_save(
    cx: &mut TestAppContext,
) {
    let root = tempfile::tempdir().unwrap();
    let settings = open_with_token(root.path(), None, cx);
    navigate(settings, "app:account", cx);
    choose_other(settings, cx);
    settings
        .read_with(cx, |settings, cx| {
            assert_eq!(
                settings
                    .account
                    .read(cx)
                    .selected_value()
                    .map(String::as_str),
                Some(OTHER)
            );
            assert_eq!(prefs::get(cx, GITHUB_ACCOUNT_KEY).as_deref(), Some(INITIAL));
            assert!(settings.has_unsaved_changes(cx));
        })
        .unwrap();
    rendered(settings, cx, |window, _| {
        assert_eq!(window.find("settings-github-account").focused(), Some(true))
    });
    for destination in ["board:github", "board:actions", "extension:fixture-import"] {
        navigate(settings, destination, cx);
        rendered(settings, cx, |window, _| {
            assert_summary(
                window,
                &format!("GitHub account {OTHER}"),
                destination.starts_with("board:"),
            )
        });
    }
    navigate(settings, "app:account", cx);
    rendered(settings, cx, |window, cx| {
        window.click("settings-github-account", cx)
    });
    cx.run_until_parked();
    rendered(settings, cx, |window, cx| window.press("escape", cx));
    cx.run_until_parked();
    rendered(settings, cx, |window, _| {
        assert_eq!(window.find("settings-github-account").focused(), Some(true))
    });
    navigate(settings, "extension:fixture-import", cx);
    rendered(settings, cx, |window, cx| window.click("fixture-save", cx));
    cx.run_until_parked();
    settings
        .read_with(cx, |settings, cx| {
            assert!(!settings.has_unsaved_changes(cx));
            assert_eq!(prefs::get(cx, GITHUB_ACCOUNT_KEY).as_deref(), Some(OTHER));
        })
        .unwrap();
}

fn replace_token(settings: WindowHandle<Settings>, cx: &mut TestAppContext) {
    rendered(settings, cx, |window, cx| {
        window
            .within(("saved-token", GITHUB_TOKEN))
            .click("clear-saved-token", cx);
        window
            .within(("saved-token", GITHUB_TOKEN))
            .click("secret-input", cx);
        window.input(REPLACEMENT, cx);
        assert_eq!(
            window
                .within(("saved-token", GITHUB_TOKEN))
                .find("secret-input")
                .value(),
            None
        );
    });
}

fn undo_clear_and_reject_input(settings: WindowHandle<Settings>, cx: &mut TestAppContext) {
    rendered(settings, cx, |window, cx| {
        window
            .within(("saved-token", GITHUB_TOKEN))
            .click("clear-saved-token", cx);
        assert!(
            window
                .within(("saved-token", GITHUB_TOKEN))
                .find("saved-token-state")
                .visible()
        );
        window
            .within(("saved-token", GITHUB_TOKEN))
            .click("secret-input", cx);
        window.input("test-only-blocked-input", cx);
    });
    settings
        .read_with(cx, |settings, cx| {
            assert!(
                settings.form.tokens[GITHUB_TOKEN]
                    .input
                    .read(cx)
                    .value()
                    .is_empty()
            );
            assert!(matches!(
                settings.form.tokens[GITHUB_TOKEN].edit(cx),
                TokenEdit::Keep
            ));
        })
        .unwrap();
}

#[gpui_kit::test]
fn clear_and_replacement_stay_in_the_account_draft_and_cancel_keeps_disk_and_account(
    cx: &mut TestAppContext,
) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), cx);
    let original_config = std::fs::read(root.path().join("config.json")).unwrap();
    let original_state = std::fs::read(root.path().join("state.json")).unwrap();
    navigate(settings, "app:account", cx);
    choose_other(settings, cx);
    replace_token(settings, cx);
    navigate(settings, "board:github", cx);
    navigate(settings, "app:account", cx);
    settings
        .read_with(cx, |settings, cx| {
            let token = &settings.form.tokens[GITHUB_TOKEN];
            assert!(token.clear);
            assert_eq!(token.input.read(cx).value().as_ref(), REPLACEMENT);
            assert!(matches!(token.edit(cx), TokenEdit::Replace(_)));
            assert!(settings.has_unsaved_changes(cx));
        })
        .unwrap();
    undo_clear_and_reject_input(settings, cx);
    replace_token(settings, cx);
    navigate(settings, "extension:fixture-import", cx);
    rendered(settings, cx, |window, cx| {
        window.click("fixture-cancel", cx)
    });
    cx.run_until_parked();
    assert!(settings.read_with(cx, |_, _| ()).is_err());
    assert_eq!(
        std::fs::read(root.path().join("config.json")).unwrap(),
        original_config
    );
    assert_eq!(
        std::fs::read(root.path().join("state.json")).unwrap(),
        original_state
    );
    cx.update(|cx| assert_eq!(prefs::get(cx, GITHUB_ACCOUNT_KEY).as_deref(), Some(INITIAL)));
}

#[gpui_kit::test]
fn token_replacement_on_account_saves_once_and_empties_the_shared_input(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), cx);
    navigate(settings, "app:account", cx);
    replace_token(settings, cx);
    navigate(settings, "extension:fixture-import", cx);
    rendered(settings, cx, |window, cx| window.click("fixture-save", cx));
    cx.run_until_parked();
    settings
        .read_with(cx, |settings, cx| {
            assert!(!settings.form.tokens[GITHUB_TOKEN].clear);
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
    let saved = subspace_core::config::load(&root.path().join("config.json")).0;
    assert_eq!(saved.github.token.as_ref().unwrap().expose(), REPLACEMENT);
    assert!(
        SettingsFile::open(&root.path().join("config.json"))
            .unwrap()
            .token_present("github")
    );
}
