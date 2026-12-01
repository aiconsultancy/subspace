use std::sync::atomic::{AtomicBool, Ordering};

use subspace_framework::agent_tools::{CallMonitor, WriteService as _};

use super::{Operation, prepared_draft};
use crate::drafts::{Draft, Drafts, Name, Origin, RelPath, Template};
use crate::store::Paths;
use crate::tools::TsxTools;
use crate::tools::tests::config;

fn fixture() -> (tempfile::TempDir, TsxTools, Draft) {
    let (folder, file) = config(true);
    let draft = Drafts::of(&Paths::beside(&file))
        .create(
            &Name::parse("panel").unwrap(),
            Origin::Template(Template::Minimal),
        )
        .unwrap();
    (folder, TsxTools { config_file: file }, draft)
}

fn write() -> Operation {
    Operation::WriteFile {
        draft: "panel".into(),
        path: "App.tsx".into(),
        content: "updated source".into(),
    }
}

fn create(name: Option<&str>) -> Operation {
    Operation::CreateDraft {
        name: name.map(str::to_owned),
        template: Some(Template::Minimal),
        from_package: None,
    }
}

#[test]
fn each_operation_binds_to_its_own_preceding_explicit_create() {
    let (_folder, service, draft) = fixture();
    let operations = [
        write(),
        create(Some("panel")),
        write(),
        create(Some("panel")),
        write(),
    ];
    let prepared = service.preflight(&operations).unwrap();

    assert_eq!(prepared_draft(&prepared, 0, "panel").unwrap(), draft);
    assert!(prepared_draft(&prepared, 2, "panel").is_err());
    assert!(prepared_draft(&prepared, 4, "panel").is_err());
    let mut first = draft.clone();
    first.identity.install = "0123456789abcdef".into();
    let mut second = draft;
    second.identity.install = "fedcba9876543210".into();
    {
        let mut created = prepared.created.lock().unwrap();
        created.insert(1, first.clone());
        created.insert(3, second.clone());
    }
    assert_eq!(prepared_draft(&prepared, 2, "panel").unwrap(), first);
    assert_eq!(prepared_draft(&prepared, 4, "panel").unwrap(), second);
}

#[test]
fn an_automatic_create_has_no_authority_to_replace_an_existing_binding() {
    let (_folder, service, draft) = fixture();
    let operations = [create(None), write()];
    let prepared = service.preflight(&operations).unwrap();
    // A synthetic create result with the same name must remain separate
    // from the immutable preflight identity of the write.
    let mut created = draft.clone();
    created.identity.install = "0123456789abcdef".into();
    prepared.created.lock().unwrap().insert(0, created.clone());

    assert_ne!(created.identity.install, draft.identity.install);
    assert_eq!(prepared_draft(&prepared, 1, "panel").unwrap(), draft);
}

#[test]
fn turning_mode_off_after_preflight_refuses_every_operation() {
    let (_folder, service, draft) = fixture();
    let operations = [
        write(),
        Operation::DeleteFile {
            draft: "panel".into(),
            path: "App.tsx".into(),
        },
        Operation::Test {
            draft: "panel".into(),
        },
        Operation::Build {
            draft: "panel".into(),
        },
        create(Some("other")),
    ];
    let prepared = service.preflight(&operations).unwrap();
    let path = RelPath::parse("App.tsx").unwrap();
    let before = draft.read(&path).unwrap();
    std::fs::write(&service.config_file, "{}").unwrap();

    for (index, operation) in operations.iter().enumerate() {
        let error = service.write(index, operation, &prepared).unwrap_err();
        assert!(error.contains("Developer mode is off"), "{error}");
    }
    assert_eq!(draft.read(&path).unwrap(), before);
    assert!(!draft.output_dir().exists());
    assert!(
        Drafts::of(&Paths::beside(&service.config_file))
            .open(&Name::parse("other").unwrap())
            .is_err()
    );
}

#[derive(Default)]
struct CancelAfterFirstCheck(AtomicBool);

impl CallMonitor for CancelAfterFirstCheck {
    fn cancelled(&self) -> bool {
        self.0.swap(true, Ordering::Relaxed)
    }
}

#[test]
fn cancelled_calls_do_not_start_test_or_build_after_the_draft_lock() {
    let (_folder, service, draft) = fixture();
    let operations = [
        Operation::Test {
            draft: "panel".into(),
        },
        Operation::Build {
            draft: "panel".into(),
        },
    ];
    let prepared = service.preflight(&operations).unwrap();
    for (index, operation) in operations.iter().enumerate() {
        let monitor = CancelAfterFirstCheck::default();
        let result = service
            .write_monitored(index, operation, &prepared, &monitor)
            .unwrap();
        assert_eq!(result["passed"], false);
        assert!(result["output"].as_str().unwrap().contains("cancelled"));
    }
    assert!(!draft.output_dir().exists());
}
