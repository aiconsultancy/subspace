use gpui_kit::TestAppContext;

use super::PackageOwner;
use crate::TsxSpaces;
use crate::fixtures::{package, signer};
use crate::store::{self, Installed, Paths};
use crate::studio::{Owner, Tab};

fn packages() -> (tempfile::TempDir, Vec<Installed>) {
    let root = tempfile::tempdir().unwrap();
    let paths = Paths::beside(&root.path().join("config.json"));
    let signer = signer();
    let source = root.path().join("fixture.nshpkg");
    std::fs::write(&source, package(&signer, "dev.example.app", 1, false)).unwrap();
    let roots = [signer.root];
    store::install(&paths, &roots, &source).unwrap();
    let mut packages = store::installed(&paths, &roots);
    set_source(&mut packages[0], "version one");
    (root, packages)
}

fn set_source(package: &mut Installed, text: &str) {
    package.state.as_mut().unwrap().bundle.source_map = Some(
        serde_json::json!({
            "sources": ["App.tsx"], "sourcesContent": [text],
        })
        .to_string()
        .into(),
    );
}

#[test]
fn package_source_binding_checks_file_hash_install_and_signer() {
    let (_root, packages) = packages();
    let package = &packages[0];
    let owner = PackageOwner::of(package).unwrap();
    assert!(owner.matches(package));
    let mut changed = package.clone();
    changed.file = changed.file.with_extension("other.nshpkg");
    assert!(!owner.matches(&changed));
    let mut changed = package.clone();
    changed.state.as_mut().unwrap().sha256.push('a');
    assert!(!owner.matches(&changed));
    let mut changed = package.clone();
    changed.state.as_mut().unwrap().identity.install.push('a');
    assert!(!owner.matches(&changed));
    let mut changed = package.clone();
    changed.state.as_mut().unwrap().identity.key_id.push('a');
    assert!(!owner.matches(&changed));
    let mut refused = package.clone();
    refused.state = Err("fixture verification refused".into());
    assert!(!owner.matches(&refused));
}

#[gpui_kit::test]
fn refreshed_package_source_replaces_old_text_and_clears_refused_source(cx: &mut TestAppContext) {
    cx.update(gpui_kit::init);
    let (_root, packages) = packages();
    let (board, cx) = cx.add_window_view(move |window, cx| {
        let mut board = TsxSpaces::empty(cx);
        board.config_file = None;
        board.selected = Some(packages[0].file.clone());
        board.packages = Some(packages);
        board.tab = Tab::Source;
        board.open_source(window, cx);
        board
    });
    board.update_in(cx, |board, window, cx| {
        let mut packages = board.packages.clone().unwrap();
        let verified = packages[0].state.as_mut().unwrap();
        verified.sha256.push('a');
        set_source(&mut packages[0], "version two");
        board.packages = Some(packages.clone());
        assert!(
            board
                .file_text(&crate::drafts::RelPath::parse("App.tsx").unwrap())
                .is_err()
        );
        let saved = board.saved.clone();
        board.show(saved, packages.clone(), false, window, cx);
        let source = board.source.as_ref().unwrap();
        assert_eq!(source.editor.read(cx).value().as_ref(), "version two");
        assert!(source.read_only());
        packages[0].file = packages[0].file.with_extension("other.nshpkg");
        set_source(&mut packages[0], "different selection");
        let saved = board.saved.clone();
        board.show(saved, packages.clone(), false, window, cx);
        assert_eq!(
            board
                .source
                .as_ref()
                .unwrap()
                .editor
                .read(cx)
                .value()
                .as_ref(),
            "different selection"
        );
        packages[0].state = Err("fixture verification refused".into());
        let saved = board.saved.clone();
        board.show(saved, packages, false, window, cx);
        let source = board.source.as_ref().unwrap();
        assert!(matches!(source.owner, Owner::Unavailable));
        assert!(source.open.is_none());
        assert!(source.package_files.is_empty());
        assert_eq!(source.editor.read(cx).value().as_ref(), "");
    });
}
