use std::fs;
use std::path::Path;

use serde_json::{Map, Value, json};

use super::SettingsFile;

fn read(path: &Path) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn values(value: Value) -> Map<String, Value> {
    value.as_object().unwrap().clone()
}

/// A config file and an owner-only `example-space` file with a saved token.
fn fixture() -> (tempfile::TempDir, std::path::PathBuf, SettingsFile) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    let board = crate::config::board_file(&path, "example-space");
    fs::create_dir_all(board.parent().unwrap()).unwrap();
    let saved = json!({"endpoint": "https://example.com", "token": "test-only-old", "unknown": 7});
    fs::write(&board, saved.to_string()).unwrap();
    crate::private_file::set_owner_only(&board).unwrap();
    let mut file = SettingsFile::open(&path).unwrap();
    file.open_board_settings("example-space", &["token"])
        .unwrap();
    (dir, board, file)
}

#[test]
fn declared_secrets_keep_replace_and_clear_in_the_space_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    let mut file = SettingsFile::open(&path).unwrap();
    assert!(
        file.open_board_settings("example-space", &["token"])
            .unwrap()
            .is_empty()
    );
    let mut edits = file.values().clone();
    edits.board_files.insert(
        "example-space".into(),
        values(json!({"token": "test-only-new", "keep": 7})),
    );
    file.save(&edits).unwrap();
    let board = crate::config::board_file(&path, "example-space");
    assert_eq!(read(&board)["token"], "test-only-new");
    assert!(
        !file
            .board_settings_values("example-space")
            .contains_key("token")
    );
    edits
        .board_files
        .insert("example-space".into(), values(json!({"keep": 9})));
    file.save(&edits).unwrap();
    assert_eq!(read(&board)["token"], "test-only-new");
    edits
        .board_files
        .insert("example-space".into(), values(json!({"token": null})));
    file.save(&edits).unwrap();
    assert_eq!(read(&board), json!({"keep": 9}));
    assert!(!file.board_settings_secret_present("example-space", "token"));
}

#[test]
fn saved_values_reach_the_editor_without_secrets_and_keep_unknown_keys() {
    let (_dir, board, mut file) = fixture();
    let saved = file.board_settings_values("example-space");
    assert_eq!(saved["endpoint"], "https://example.com");
    assert!(!saved.contains_key("token"));
    assert!(file.board_settings_secret_present("example-space", "token"));
    let mut edits = file.values().clone();
    edits.board_files.insert(
        "example-space".into(),
        values(json!({"endpoint": "https://new.example.com"})),
    );
    file.save(&edits).unwrap();
    assert_eq!(
        read(&board),
        json!({"endpoint": "https://new.example.com", "token": "test-only-old", "unknown": 7})
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            fs::metadata(&board).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[test]
fn invalid_secrets_and_changed_declarations_write_nothing() {
    let (_dir, board, mut file) = fixture();
    let original = fs::read(&board).unwrap();
    assert!(file.open_board_settings("example-space", &[]).is_err());
    for invalid in [json!(" "), json!(true)] {
        let mut edits = file.values().clone();
        edits
            .board_files
            .insert("example-space".into(), values(json!({"token": invalid})));
        assert!(file.save(&edits).is_err());
        assert_eq!(fs::read(&board).unwrap(), original);
    }
}

#[cfg(unix)]
#[test]
fn an_insecure_spaces_secret_is_never_honoured_or_sent_to_an_editor() {
    use std::os::unix::fs::PermissionsExt as _;
    let (_dir, board, file) = fixture();
    fs::set_permissions(&board, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(!file.board_settings_secret_present("example-space", "token"));
    assert!(
        !file
            .board_settings_values("example-space")
            .contains_key("token")
    );
}

#[cfg(unix)]
#[test]
fn an_untrusted_declared_secret_is_not_promoted_by_an_unrelated_save() {
    use std::os::unix::fs::PermissionsExt as _;

    let (dir, board, _) = fixture();
    fs::set_permissions(&board, fs::Permissions::from_mode(0o644)).unwrap();
    let mut file = SettingsFile::open(&dir.path().join("config.json")).unwrap();
    let opened = file
        .open_board_settings("example-space", &["token"])
        .unwrap();
    assert_eq!(opened["endpoint"], "https://example.com");
    assert!(!opened.contains_key("token"));

    let mut edits = file.values().clone();
    edits.board_files.insert(
        "example-space".into(),
        values(json!({"endpoint": "https://new.example.com"})),
    );
    file.save(&edits).unwrap();

    assert_eq!(
        read(&board),
        json!({"endpoint": "https://new.example.com", "unknown": 7})
    );
    assert_eq!(
        fs::metadata(&board).unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(!file.board_settings_secret_present("example-space", "token"));
}

#[cfg(unix)]
#[test]
fn a_permissions_only_change_rejects_save_before_writing_any_file() {
    use super::SettingsError;
    use std::os::unix::fs::PermissionsExt as _;

    let (dir, board, mut file) = fixture();
    let original = fs::read(&board).unwrap();
    fs::set_permissions(&board, fs::Permissions::from_mode(0o644)).unwrap();
    file.open_board_settings("example-space", &["token"])
        .unwrap();
    let mut edits = file.values().clone();
    edits.board_files.insert(
        "example-space".into(),
        values(json!({"endpoint": "https://new.example.com"})),
    );

    let error = file.save(&edits).unwrap_err();
    assert!(
        matches!(&error, SettingsError::BoardFile { file, error } if file == &board && matches!(**error, SettingsError::Stale))
    );
    assert_eq!(fs::read(&board).unwrap(), original);
    assert_eq!(
        fs::metadata(&board).unwrap().permissions().mode() & 0o777,
        0o644
    );
    assert!(!dir.path().join("config.json").exists());
}

#[test]
fn renamed_space_secret_settings_read_and_save_the_former_file() {
    let dir = tempfile::tempdir().unwrap();
    let config = dir.path().join("config.json");
    let former = crate::config::board_file(&config, "example-old");
    fs::create_dir_all(former.parent().unwrap()).unwrap();
    fs::write(
        &former,
        json!({"endpoint": "https://example.com", "token": "fixture-only"}).to_string(),
    )
    .unwrap();
    crate::private_file::set_owner_only(&former).unwrap();

    let renames =
        crate::former_ids::Renames::from([("example-old".to_owned(), "example-new".to_owned())]);
    let mut file = SettingsFile::open_with(&config, &renames).unwrap();
    let opened = file.open_board_settings("example-new", &["token"]).unwrap();
    assert_eq!(opened["endpoint"], "https://example.com");
    assert!(!opened.contains_key("token"));
    assert!(file.board_settings_secret_present("example-new", "token"));

    let mut edits = file.values().clone();
    edits.board_files.insert(
        "example-new".into(),
        values(json!({"endpoint": "https://new.example.com"})),
    );
    file.save(&edits).unwrap();

    assert_eq!(read(&former)["token"], "fixture-only");
    assert_eq!(read(&former)["endpoint"], "https://new.example.com");
    assert!(!crate::config::board_file(&config, "example-new").exists());
}
