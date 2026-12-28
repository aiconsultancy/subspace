use std::fs;
use std::path::Path;
use std::sync::Arc;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{App, AppContext as _, TestAppContext, Window, WindowHandle};
use serde_json::{Map, Value, json};
use subspace_core::{
    config,
    credentials::{Credentials, GitHubAccounts},
    settings::SettingsFile,
};
use subspace_dashboard::Services;
use subspace_dashboard::settings::{
    ConnectionField, ConnectionSettings, SecretField, SettingsEditor,
};

use super::{Settings, SettingsPage};

const SECRET: SecretField =
    SecretField::new("token", "Example token").with_env_var("EXAMPLE_TOKEN");
const FIELDS: &[ConnectionField] = &[ConnectionField::Secret(SECRET)];
const ROW: &str = "settings-secret:example-service:token";

fn factory(
    saved: Map<String, Value>,
    enabled: bool,
    window: &mut Window,
    cx: &mut App,
) -> SettingsEditor {
    assert!(
        !saved.contains_key("token"),
        "saved secrets cannot enter a Space editor"
    );
    super::board_editor_tests::factory(saved, enabled, window, cx)
}

fn open(root: &Path, cx: &mut TestAppContext) -> WindowHandle<Settings> {
    let path = root.join("config.json");
    fs::write(&path, json!({"unknown": {"keep": true}}).to_string()).unwrap();
    let fixtures = [
        ("example-service", "service", "test-only-old"),
        ("example-space", "nested", "test-only-nested"),
    ];
    for (id, ordered, token) in fixtures {
        let board = config::board_file(&path, id);
        fs::create_dir_all(board.parent().unwrap()).unwrap();
        let saved = json!({"ordered": [ordered], "token": token, "unknown": 7});
        fs::write(&board, saved.to_string()).unwrap();
        subspace_core::private_file::set_owner_only(&board).unwrap();
    }
    cx.update(|cx| {
        crate::theme::preview_tests::init_app(cx, root, root.join("state.json"));
        crate::theme::preview_tests::initialize_bundled(cx);
        let boards = ["example-service", "example-space"].map(|id| {
            let mut board = super::navigation_tests::registration();
            board.id = id;
            board.settings.sections = &[];
            board.settings_editor = Some(factory);
            board.connection = ConnectionSettings::new(FIELDS);
            board
        });
        cx.set_global(crate::registry::IncludedBoards(boards.into()));
        let (config, _) =
            config::load_with_boards(&path, fixtures.map(|(id, _, _)| (id, vec![SECRET.key])));
        cx.set_global(Services {
            credentials: Arc::new(Credentials::from_system(&config)),
            config: Arc::new(config),
            tools: subspace_agent_tools::Catalog::new(vec![]).unwrap(),
            search: None,
            config_file: path.clone(),
        });
    });
    let file = SettingsFile::open(&path).unwrap();
    cx.add_window(move |window, cx| Settings::new(file, GitHubAccounts::default(), window, cx))
}

fn render(
    settings: WindowHandle<Settings>,
    cx: &mut TestAppContext,
    act: impl FnOnce(&mut Window, &mut App),
) {
    cx.update_window(settings.into(), |_, window, cx| {
        window.render_frame(cx);
        act(window, cx);
    })
    .unwrap();
    cx.run_until_parked();
}

fn show(settings: WindowHandle<Settings>, id: &'static str, cx: &mut TestAppContext) {
    settings
        .update(cx, |settings, _, cx| {
            settings.page = SettingsPage::Board(id);
            cx.notify();
        })
        .unwrap();
}

fn save(settings: WindowHandle<Settings>, cx: &mut TestAppContext) {
    settings
        .update(cx, |settings, window, cx| {
            assert!(settings.save(window, cx).is_ok());
            assert!(!settings.has_unsaved_changes(cx));
            assert!(
                settings.connection_secrets.iter().all(|draft| draft
                    .input
                    .read(cx)
                    .value()
                    .is_empty()
                    && !draft.clear)
            );
        })
        .unwrap();
}

fn read(root: &Path, id: &str) -> Value {
    let file = subspace_core::config::board_file(&root.join("config.json"), id);
    serde_json::from_slice(&fs::read(file).unwrap()).unwrap()
}

fn rebase(settings: WindowHandle<Settings>, root: &Path, id: &str, cx: &mut TestAppContext) {
    let mut manager = SettingsFile::open(&root.join("config.json")).unwrap();
    let entry = Map::from_iter([("url".into(), json!("https://example.com"))]);
    manager.update_web_board(id, Some(entry)).unwrap();
    settings
        .update(cx, |settings, window, cx| {
            settings.reconcile_boards(window, cx)
        })
        .unwrap();
}

fn assert_live_fields(cx: &mut TestAppContext, id: &str, ordered: &str) {
    cx.update(|cx| {
        let fields = &cx.global::<Services>().config.board_settings[id];
        assert_eq!(
            *fields,
            Map::from_iter([
                ("ordered".into(), json!([ordered])),
                ("unknown".into(), json!(7)),
            ])
        );
    });
}

#[gpui_kit::test]
fn space_editors_load_nonsecret_fields_and_save_their_own_files(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), cx);
    settings
        .read_with(cx, |settings, cx| {
            assert_eq!(
                settings.board_editors[0].editor.snapshot(cx),
                json!("[\"service\"]")
            );
            assert_eq!(
                settings.board_editors[1].editor.snapshot(cx),
                json!("[\"nested\"]")
            );
            assert!(
                settings
                    .connection_secrets
                    .iter()
                    .all(|draft| draft.saved && draft.input.read(cx).value().is_empty())
            );
            assert!(!settings.has_unsaved_changes(cx));
        })
        .unwrap();
    for id in ["example-service", "example-space"] {
        show(settings, id, cx);
        render(settings, cx, |window, cx| {
            window.click("fixture-editor-input", cx);
            window.press("secondary-a", cx);
            window.input(r#"["edited"]"#, cx);
        });
    }
    rebase(settings, root.path(), "notes", cx);
    save(settings, cx);
    assert_live_fields(cx, "example-service", "edited");
    assert_live_fields(cx, "example-space", "edited");
    assert_eq!(
        read(root.path(), "example-service"),
        json!({"ordered": ["edited"], "token": "test-only-old", "unknown": 7})
    );
    assert_eq!(
        read(root.path(), "example-space"),
        json!({"ordered": ["edited"], "token": "test-only-nested", "unknown": 7})
    );
    let config: Value =
        serde_json::from_slice(&fs::read(root.path().join("config.json")).unwrap()).unwrap();
    assert_eq!(config["unknown"], json!({"keep": true}));
    assert!(!config.to_string().contains("test-only-"));
}

#[gpui_kit::test]
fn space_secrets_use_shared_replace_clear_controls_and_never_enter_state(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), cx);
    show(settings, "example-service", cx);
    render(settings, cx, |window, cx| {
        assert_eq!(
            window.within(ROW).find("secret-input").label(),
            Some("Example token, token saved. Clear the saved token to change it.")
        );
        window.within(ROW).click("clear-saved-token", cx);
    });
    render(settings, cx, |window, cx| {
        window.within(ROW).click("secret-input", cx);
        window.input("test-only-new", cx);
    });
    settings
        .read_with(cx, |settings, cx| {
            assert!(settings.has_unsaved_changes(cx));
        })
        .unwrap();
    rebase(settings, root.path(), "notes", cx);
    save(settings, cx);
    assert_live_fields(cx, "example-service", "service");
    assert_eq!(
        read(root.path(), "example-service")["token"],
        "test-only-new"
    );
    save(settings, cx);
    assert_eq!(
        read(root.path(), "example-service")["token"],
        "test-only-new"
    );
    render(settings, cx, |window, cx| {
        window.within(ROW).click("clear-saved-token", cx);
    });
    rebase(settings, root.path(), "wiki", cx);
    save(settings, cx);
    assert_live_fields(cx, "example-service", "service");
    assert!(read(root.path(), "example-service").get("token").is_none());
    assert_eq!(read(root.path(), "example-service")["unknown"], 7);
    assert_eq!(
        read(root.path(), "example-space")["token"],
        "test-only-nested"
    );
    let state = fs::read_to_string(root.path().join("state.json")).unwrap();
    assert!(!state.contains("test-only-"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let file =
            subspace_core::config::board_file(&root.path().join("config.json"), "example-service");
        assert_eq!(
            fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[cfg(unix)]
#[gpui_kit::test]
fn a_permissions_only_change_also_blocks_a_preferences_only_save(cx: &mut TestAppContext) {
    use std::os::unix::fs::PermissionsExt as _;

    let root = tempfile::tempdir().unwrap();
    let settings = open(root.path(), cx);
    rebase(settings, root.path(), "notes", cx);
    let config = root.path().join("config.json");
    let board = config::board_file(&config, "example-service");
    let original = fs::read(&board).unwrap();
    let main = fs::read(&config).unwrap();
    fs::set_permissions(&board, fs::Permissions::from_mode(0o644)).unwrap();
    settings
        .update(cx, |settings, window, cx| {
            settings.check_updates = !settings.check_updates;
            assert!(settings.has_unsaved_changes(cx));
            let error = settings.save(window, cx).unwrap_err();
            assert!(error.starts_with(&board.display().to_string()), "{error}");
            assert!(settings.has_unsaved_changes(cx));
        })
        .unwrap();
    assert_eq!(fs::read(&board).unwrap(), original);
    assert_eq!(fs::read(&config).unwrap(), main);
}
