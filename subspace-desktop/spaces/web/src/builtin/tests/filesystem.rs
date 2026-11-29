use super::*;

#[test]
fn a_failed_swap_puts_the_previous_files_back() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("probe");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("index.html"), "previous").unwrap();
    let missing = home.path().join("missing");
    let aside = home.path().join("aside");
    assert!(swap_in(&missing, &root, &aside).is_err());
    assert_eq!(std::fs::read(root.join("index.html")).unwrap(), b"previous");
    assert!(!aside.exists());
}

#[cfg(unix)]
#[test]
fn a_link_in_place_of_the_folder_is_replaced_not_followed() {
    let home = tempfile::tempdir().unwrap();
    let config = home.path().join("config.json");
    let store = home.path().join("store");
    let elsewhere = home.path().join("elsewhere");
    std::fs::create_dir_all(elsewhere.join("src")).unwrap();
    for (relative, bytes) in PROBE.files {
        std::fs::write(elsewhere.join(relative), bytes).unwrap();
    }
    std::fs::create_dir_all(&store).unwrap();
    std::os::unix::fs::symlink(&elsewhere, store.join("probe")).unwrap();
    assert!(install(&PROBE, &config, &store).unwrap());
    let root = store.join("probe");
    assert!(std::fs::symlink_metadata(&root).unwrap().is_dir());
    assert_eq!(
        std::fs::read(root.join("index.html")).unwrap(),
        b"<p>probe</p>"
    );
    // The link's target is untouched, and only the folder is in the store.
    assert_eq!(std::fs::read_dir(&elsewhere).unwrap().count(), 3);
    assert_eq!(std::fs::read_dir(&store).unwrap().count(), 1);
}

#[cfg(unix)]
#[test]
fn a_linked_config_file_is_saved_through_the_link() {
    let home = tempfile::tempdir().unwrap();
    let target = home.path().join("dotfiles").join("config.json");
    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
    write(&target, json!({"repos": ["acme/web"]}));
    let config = home.path().join("config.json");
    std::os::unix::fs::symlink(&target, &config).unwrap();
    assert!(install(&PROBE, &config, &home.path().join("store")).unwrap());
    assert!(
        std::fs::symlink_metadata(&config)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    let saved = saved(&target);
    assert_eq!(saved["repos"], json!(["acme/web"]));
    assert_eq!(saved["webBoards"]["probe"]["builtIn"], true);
}
