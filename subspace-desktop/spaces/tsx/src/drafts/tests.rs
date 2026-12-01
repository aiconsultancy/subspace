mod files;

use std::os::unix::fs::PermissionsExt as _;
use std::path::Path;

use super::RevisionError;
use super::{APP_ID_PREFIX, Drafts, KEY_ID, MANIFEST, Name, Origin, RelPath, Template, app_id};
use crate::store::Paths;

pub(super) fn store() -> (tempfile::TempDir, Paths, Drafts) {
    let folder = tempfile::tempdir().unwrap();
    let paths = Paths::beside(&folder.path().join("config.json"));
    let drafts = Drafts::of(&paths);
    (folder, paths, drafts)
}

pub(super) fn name(text: &str) -> Name {
    Name::parse(text).unwrap()
}

pub(super) fn minimal(drafts: &Drafts, text: &str) -> super::Draft {
    drafts
        .create(&name(text), Origin::Template(Template::Minimal))
        .unwrap()
}

#[test]
fn names_and_paths_refuse_anything_outside_the_draft() {
    for bad in [
        "",
        "A",
        "1x",
        "a/b",
        "a..b.",
        "../x",
        "x y",
        &"a".repeat(41),
    ] {
        assert!(Name::parse(bad).is_err(), "{bad:?}");
    }
    assert!(Name::parse("cpu-panel-2").is_ok());
    for bad in [
        "",
        "/etc/passwd",
        "../x",
        "a/../../x",
        ".nsh/out",
        "src/.hidden",
        "a\\b",
        "a//b",
        "CON",
        "nul.txt",
        "COM1.tsx",
        "COM¹.txt",
        "folder/aux.json",
        "trailing.",
        "trailing ",
        "bad?.tsx",
        "bad\u{1f}.tsx",
    ] {
        assert!(RelPath::parse(bad).is_err(), "{bad:?}");
    }
    assert_eq!(RelPath::parse("src/App.tsx").unwrap().language(), "tsx");
    assert_eq!(RelPath::parse("src/App.TSX").unwrap().language(), "tsx");
}

#[test]
fn a_new_draft_is_an_owner_only_project_with_its_own_identity() {
    let (_folder, paths, drafts) = store();
    let draft = minimal(&drafts, "hello");
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&paths.drafts()), 0o700);
    assert_eq!(mode(&draft.dir), 0o700);
    assert_eq!(draft.identity.app_id, format!("{APP_ID_PREFIX}hello"));
    assert_eq!(draft.identity.key_id, KEY_ID);
    assert!(!draft.identity.install.is_empty());
    let state = draft.state_dir().unwrap();
    let runtime = paths.draft_runtime(&draft.identity.app_id, KEY_ID, &draft.identity.install);
    let install = paths.draft_data(&draft.identity.app_id, KEY_ID, &draft.identity.install);
    assert_eq!(state.parent(), Some(install.as_path()));
    assert_eq!(runtime.parent(), Some(install.as_path()));
    assert_ne!(state, runtime);
    let manifest = draft.read(&RelPath::parse(MANIFEST).unwrap()).unwrap();
    assert!(manifest.contains("\"id\": \"draft.hello\""), "{manifest}");
    let files: Vec<String> = draft
        .files()
        .unwrap()
        .iter()
        .map(|f| f.path.to_string())
        .collect();
    assert!(files.contains(&"App.tsx".to_owned()), "{files:?}");
    assert_eq!(drafts.list().len(), 1);
}

#[test]
fn a_draft_keeps_its_app_id_whatever_its_manifest_says() {
    let (_folder, paths, drafts) = store();
    let draft = minimal(&drafts, "pinned");
    let manifest = RelPath::parse(MANIFEST).unwrap();
    draft
        .write(&manifest, r#"{"name":"Mine","id":"dev.subspace.system-monitor","capabilities":{"host":["subspace.system.metrics"]}}"#)
        .unwrap();
    let draft = drafts.open(&name("pinned")).unwrap();
    assert_eq!(draft.identity.app_id, "draft.pinned");
    assert_eq!(draft.title, "Mine");
    assert_eq!(draft.identity.declared.len(), 1);
    // Its storage is under its own app ID and the unsigned key.
    assert_eq!(
        paths.data(&draft.identity.app_id, &draft.identity.key_id),
        paths.data("draft.pinned", KEY_ID)
    );
    assert_ne!(
        paths.data(&draft.identity.app_id, &draft.identity.key_id),
        paths.data("dev.subspace.system-monitor", &draft.identity.key_id)
    );
    assert!(draft.delete_file(&manifest).is_err());
}

#[test]
fn a_stale_editor_revision_cannot_overwrite_a_newer_draft_file() {
    let (_folder, _paths, drafts) = store();
    let draft = minimal(&drafts, "revision");
    let path = RelPath::parse("App.tsx").unwrap();
    let opened = draft.read(&path).unwrap();
    draft.write(&path, "approved concurrent edit").unwrap();

    let conflict = draft
        .write_if_unchanged(&path, &opened, "stale editor contents")
        .unwrap_err();

    assert!(matches!(conflict, RevisionError::Conflict));
    assert_eq!(draft.read(&path).unwrap(), "approved concurrent edit");
}

#[test]
fn recreating_a_missing_file_is_explicit_and_will_not_overwrite_a_replacement() {
    let (_folder, _paths, drafts) = store();
    let draft = minimal(&drafts, "recreate");
    let path = RelPath::parse("App.tsx").unwrap();
    std::fs::remove_file(draft.dir.join("App.tsx")).unwrap();

    let recreated = draft.write_if_missing(&path, "recovered editor buffer");

    assert_eq!(recreated.unwrap(), "recovered editor buffer");
    assert_eq!(draft.read(&path).unwrap(), "recovered editor buffer");
    let replacement = draft.write_if_missing(&path, "must not replace");
    assert!(match replacement {
        Err(RevisionError::Conflict) => true,
        Err(RevisionError::Missing | RevisionError::Failed(_)) | Ok(_) => false,
    });
    assert_eq!(draft.read(&path).unwrap(), "recovered editor buffer");
}

#[path = "tests/lifecycle.rs"]
mod lifecycle;
