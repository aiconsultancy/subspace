use super::{Drafts, MANIFEST, Name, Origin, RelPath, RevisionError, Template};
use crate::store::Paths;

fn store() -> (tempfile::TempDir, Paths, Drafts) {
    let folder = tempfile::tempdir().unwrap();
    let paths = Paths::beside(&folder.path().join("config.json"));
    let drafts = Drafts::of(&paths);
    (folder, paths, drafts)
}

fn draft(drafts: &Drafts, name: &str) -> super::Draft {
    drafts
        .create(
            &Name::parse(name).unwrap(),
            Origin::Template(Template::Minimal),
        )
        .unwrap()
}

#[test]
fn source_mutations_do_not_race_a_build_or_test_using_the_name_lock() {
    let (_folder, _paths, drafts) = store();
    let draft = draft(&drafts, "owned");
    let source = RelPath::parse("App.tsx").unwrap();
    let revision = draft.read(&source).unwrap();
    let lock = draft.lock_name().unwrap();

    assert!(draft.write(&source, "change").is_err());
    assert!(matches!(
        draft.write_if_unchanged(&source, &revision, "change"),
        Err(RevisionError::Failed(_))
    ));
    assert!(draft.delete_file(&source).is_err());
    assert_eq!(draft.read(&source).unwrap(), revision);
    drop(lock);
    draft.write(&source, "change").unwrap();
    assert_eq!(draft.read(&source).unwrap(), "change");
}

#[test]
fn admission_denied_under_the_name_lock_leaves_the_draft_files_alone() {
    let (_folder, _paths, drafts) = store();
    let draft = draft(&drafts, "guarded");
    let source = RelPath::parse("App.tsx").unwrap();
    let revision = draft.read(&source).unwrap();
    let denied = || {
        assert!(draft.try_lock_name().unwrap().is_none());
        Err("Developer mode is off.".to_owned())
    };

    assert_eq!(
        draft.write_guarded(&source, "new source", denied),
        Err("Developer mode is off.".to_owned())
    );
    assert_eq!(
        draft.delete_file_guarded(&source, denied),
        Err("Developer mode is off.".to_owned())
    );
    assert_eq!(draft.read(&source).unwrap(), revision);
}

#[test]
fn an_in_progress_build_is_not_reported_as_a_build_failure() {
    let (_folder, _paths, drafts) = store();
    let draft = draft(&drafts, "building");
    let lock = draft.lock_name().unwrap();

    assert_eq!(crate::toolchain::failed_build(&draft), None);
    drop(lock);
}

#[test]
fn a_stale_draft_cannot_mutate_a_replacement_with_the_same_name() {
    let (_folder, paths, drafts) = store();
    let old = draft(&drafts, "reused");
    drafts.delete(&paths, &old).unwrap();
    let replacement = draft(&drafts, "reused");
    let source = RelPath::parse("App.tsx").unwrap();
    let revision = replacement.read(&source).unwrap();

    assert!(old.read_current(&source).is_err());
    assert!(old.write(&source, "stale").is_err());
    assert!(matches!(
        old.write_if_unchanged(&source, &revision, "stale"),
        Err(RevisionError::Failed(_))
    ));
    assert!(old.delete_file(&source).is_err());
    assert_eq!(replacement.read(&source).unwrap(), revision);
}

#[test]
fn retrying_a_failed_delete_does_not_share_data_with_a_replacement() {
    let (_folder, paths, drafts) = store();
    let old = draft(&drafts, "retry");
    let old_data = paths.draft_data(
        &old.identity.app_id,
        &old.identity.key_id,
        &old.identity.install,
    );
    std::fs::create_dir_all(old_data.parent().unwrap()).unwrap();
    std::fs::write(&old_data, "not a directory").unwrap();

    assert!(drafts.delete(&paths, &old).is_err());
    assert!(old.dir.exists());
    std::fs::remove_file(&old_data).unwrap();
    std::fs::create_dir_all(&old_data).unwrap();
    std::fs::write(old_data.join("state.json"), "{}").unwrap();
    drafts.delete(&paths, &old).unwrap();
    assert!(!old_data.exists());
    assert!(!old.dir.exists());

    let replacement = draft(&drafts, "retry");
    let replacement_data = paths.draft_data(
        &replacement.identity.app_id,
        &replacement.identity.key_id,
        &replacement.identity.install,
    );

    assert_ne!(old_data, replacement_data);
    assert!(!replacement_data.exists());
    assert!(replacement.read(&RelPath::parse(MANIFEST).unwrap()).is_ok());
}
