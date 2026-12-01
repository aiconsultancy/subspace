use std::path::Path;
use std::process::Command;

use super::{Drafts, KEY_ID, MANIFEST, Origin, RelPath, Template, app_id};
use super::{minimal, name, store};
use crate::drafts::INSTALLS;
use crate::store::Paths;

#[test]
fn concurrent_creates_reserve_a_draft_name_once() {
    let (_folder, _paths, drafts) = store();
    let name = name("reserved");
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
    let create = |drafts: Drafts, barrier: std::sync::Arc<std::sync::Barrier>| {
        let name = name.clone();
        std::thread::spawn(move || {
            barrier.wait();
            drafts.create(&name, Origin::Template(Template::Minimal))
        })
    };
    let first = create(drafts.clone(), barrier.clone());
    let second = create(drafts, barrier.clone());
    barrier.wait();

    let outcomes = [first.join().unwrap(), second.join().unwrap()];

    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(outcomes.iter().filter(|result| result.is_err()).count(), 1);
}

#[test]
fn concurrent_processes_keep_each_draft_install_index_entry() {
    if let Some(config) = std::env::var_os("TSX_TEST_DRAFT_CONFIG") {
        let config = Path::new(&config);
        let draft_name = std::env::var("TSX_TEST_DRAFT_NAME").unwrap();
        let result = Drafts::of(&Paths::beside(config))
            .create(&name(&draft_name), Origin::Template(Template::Minimal));
        assert!(result.is_ok(), "{result:?}");
        return;
    }

    let (_folder, paths, drafts) = store();
    let config = paths
        .drafts()
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("config.json");
    let test = concat!(
        module_path!(),
        "::concurrent_processes_keep_each_draft_install_index_entry"
    );
    // The test harness names tests relative to the crate.
    let (_, test) = test.split_once("::").unwrap();
    let run = |name: &str| {
        Command::new(std::env::current_exe().unwrap())
            .args(["--exact", test])
            .env("TSX_TEST_DRAFT_CONFIG", &config)
            .env("TSX_TEST_DRAFT_NAME", name)
            .spawn()
            .unwrap()
    };
    let first = run("first");
    let second = run("second");
    assert!(first.wait_with_output().unwrap().status.success());
    assert!(second.wait_with_output().unwrap().status.success());
    let names: Vec<String> = drafts
        .list()
        .into_iter()
        .map(|draft| draft.name.to_string())
        .collect();
    assert_eq!(names, ["first", "second"]);
}

#[test]
fn a_fork_keeps_the_sources_and_takes_a_new_app_id() {
    let (_folder, _paths, drafts) = store();
    let map = serde_json::json!({
        "version": 3,
        "sources": ["App.tsx", "src/view.tsx", "../outside.ts", "/abs.ts", "NSH.json", "build.rs"],
        "sourcesContent": ["import './src/view';", "export const v = 1;", "no", "no", "{\"rust\":[\"x\"]}", "no"],
    })
    .to_string();
    let draft = drafts
        .create(
            &name("monitor-fork"),
            Origin::Package {
                name: "System monitor".into(),
                source_map: map,
                host: vec!["subspace.system.facts".into()],
            },
        )
        .unwrap();
    assert_eq!(app_id(&draft.name), "draft.monitor-fork");
    assert_eq!(
        draft
            .read(&RelPath::parse("src/view.tsx").unwrap())
            .unwrap(),
        "export const v = 1;"
    );
    let files: Vec<String> = draft
        .files()
        .unwrap()
        .iter()
        .map(|f| f.path.to_string())
        .collect();
    assert!(
        !files
            .iter()
            .any(|f| f.contains("outside") || f.contains("abs")),
        "{files:?}"
    );
    assert!(!files.iter().any(|f| f == "build.rs"), "{files:?}");
    let manifest = draft.read(&RelPath::parse(MANIFEST).unwrap()).unwrap();
    assert!(!manifest.contains("rust"), "{manifest}");
    assert_eq!(draft.title, "System monitor (fork)");
    assert_eq!(draft.identity.declared.len(), 1);
}

#[test]
fn deleting_a_draft_removes_its_files_data_and_install() {
    let (_folder, paths, drafts) = store();
    let first = minimal(&drafts, "gone");
    let data = paths.draft_data(&first.identity.app_id, KEY_ID, &first.identity.install);
    let runtime = paths.draft_runtime(&first.identity.app_id, KEY_ID, &first.identity.install);
    std::fs::create_dir_all(first.state_dir().unwrap()).unwrap();
    std::fs::create_dir_all(runtime).unwrap();
    drafts.delete(&paths, &first).unwrap();
    assert!(!first.dir.exists());
    assert!(!data.exists());
    let again = minimal(&drafts, "gone");
    assert_ne!(again.identity.install, first.identity.install);
}

#[test]
fn a_stale_draft_cannot_delete_a_recreated_name() {
    let (_folder, paths, drafts) = store();
    let old = minimal(&drafts, "reused");
    let lock_path = old.dir.parent().unwrap().join(".locks").join("reused.lock");
    drafts.delete(&paths, &old).unwrap();
    let replacement = minimal(&drafts, "reused");

    let stale_delete = drafts.delete(&paths, &old);
    let current = drafts.open(&name("reused")).unwrap();

    assert!(lock_path.is_file());
    assert!(stale_delete.is_err());
    assert_ne!(old.identity.install, replacement.identity.install);
    assert_eq!(current.identity.install, replacement.identity.install);
}

#[test]
fn an_unreadable_install_index_fails_closed_for_create_and_delete() {
    let (_folder, paths, drafts) = store();
    let draft = minimal(&drafts, "indexed");
    let index = paths.drafts().join(INSTALLS);
    std::fs::write(&index, b"{malformed").unwrap();

    let create = drafts.create(&name("new"), Origin::Template(Template::Minimal));
    let delete = drafts.delete(&paths, &draft);

    assert!(create.is_err());
    assert!(delete.is_err());
    assert!(draft.dir.is_dir());
    assert!(!paths.drafts().join("new").exists());
    assert_eq!(std::fs::read(&index).unwrap(), b"{malformed");
}

#[test]
fn a_draft_without_a_registered_install_identity_cannot_be_deleted() {
    let (_folder, paths, drafts) = store();
    let draft = minimal(&drafts, "unregistered");
    std::fs::write(paths.drafts().join(INSTALLS), "{}").unwrap();

    let result = drafts.delete(&paths, &draft);

    assert!(result.is_err());
    assert!(draft.dir.is_dir());
}

#[test]
fn free_names_count_up_from_a_slug() {
    let (_folder, _paths, drafts) = store();
    assert_eq!(
        drafts.free_name("System monitor").unwrap().as_str(),
        "system-monitor"
    );
    minimal(&drafts, "system-monitor");
    assert_eq!(
        drafts.free_name("System monitor").unwrap().as_str(),
        "system-monitor-2"
    );
    assert_eq!(drafts.free_name("42").unwrap().as_str(), "panel-42");
}

#[test]
fn every_template_passes_the_draft_guard() {
    let (_folder, _paths, drafts) = store();
    for (index, template) in [Template::Minimal, Template::SystemMonitor, Template::Shader]
        .into_iter()
        .enumerate()
    {
        let draft = drafts
            .create(&name(&format!("t{index}")), Origin::Template(template))
            .unwrap();
        let checked = crate::guard::before_run(&draft.dir, &draft.identity.app_id);
        assert!(checked.is_ok(), "{template:?}: {checked:?}");
    }
}
