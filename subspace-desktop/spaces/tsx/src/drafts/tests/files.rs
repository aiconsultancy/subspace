use std::os::unix::fs::symlink;

use super::{minimal, name, store};
use crate::drafts::RelPath;

#[test]
fn multiply_linked_draft_files_are_refused() {
    let (folder, _paths, drafts) = store();
    let draft = minimal(&drafts, "linked");
    let path = RelPath::parse("App.tsx").unwrap();
    let outside = folder.path().join("outside.tsx");
    std::fs::hard_link(draft.dir.join("App.tsx"), &outside).unwrap();

    assert!(draft.read(&path).unwrap_err().contains("multiple links"));
    assert!(
        draft
            .write(&path, "replacement")
            .unwrap_err()
            .contains("multiple links")
    );
    assert!(
        draft
            .delete_file(&path)
            .unwrap_err()
            .contains("multiple links")
    );
    assert!(draft.files().unwrap_err().contains("multiple links"));
    assert!(
        std::fs::read_to_string(outside)
            .unwrap()
            .contains("function")
    );
}

#[test]
fn a_symlink_in_a_draft_is_refused_for_reading_writing_and_listing() {
    let (folder, _paths, drafts) = store();
    let draft = minimal(&drafts, "escape");
    let outside = folder.path().join("secret.txt");
    std::fs::write(&outside, "secret").unwrap();
    symlink(&outside, draft.dir.join("link.tsx")).unwrap();
    symlink(folder.path(), draft.dir.join("up")).unwrap();
    let link = RelPath::parse("link.tsx").unwrap();

    assert!(draft.read(&link).unwrap_err().contains("symlink"));
    assert!(draft.write(&link, "x").unwrap_err().contains("symlink"));
    assert!(
        draft
            .write(&RelPath::parse("up/x.tsx").unwrap(), "x")
            .unwrap_err()
            .contains("symlink")
    );
    assert!(draft.files().unwrap_err().contains("symlink"));
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "secret");
    assert!(!folder.path().join("x.tsx").exists());
}

#[test]
fn a_symlinked_draft_folder_is_not_a_draft() {
    let (folder, paths, drafts) = store();
    minimal(&drafts, "real");
    let elsewhere = folder.path().join("elsewhere");
    std::fs::create_dir(&elsewhere).unwrap();
    symlink(&elsewhere, paths.drafts().join("fake")).unwrap();

    assert!(drafts.open(&name("fake")).is_err());
    let names: Vec<String> = drafts
        .list()
        .iter()
        .map(|draft| draft.name.to_string())
        .collect();
    assert_eq!(names, ["real"]);
}
