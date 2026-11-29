use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::super::{Contents, File};
use super::verify_materialized;

static NEXT: AtomicU64 = AtomicU64::new(0);

struct Directory(PathBuf);

impl Directory {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "subspace-tree-verify-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn contents(files: &[(&str, u64)]) -> Contents {
    let mut expected = BTreeMap::new();
    let mut directories = BTreeSet::new();
    for (path, size) in files {
        expected.insert(
            (*path).to_owned(),
            File {
                size: *size,
                mode: "100644".into(),
                object: "a".repeat(40),
            },
        );
        let parts = path.split('/').collect::<Vec<_>>();
        for end in 1..parts.len() {
            directories.insert(parts[..end].join("/"));
        }
    }
    Contents {
        files: expected,
        directories,
    }
}

#[test]
fn verifier_accepts_exactly_the_validated_files() {
    let root = Directory::new();
    std::fs::create_dir(root.path().join("shared")).unwrap();
    std::fs::write(root.path().join("index.html"), "abc").unwrap();
    std::fs::write(root.path().join("shared/one.txt"), "four").unwrap();
    verify_materialized(
        root.path(),
        &contents(&[("index.html", 3), ("shared/one.txt", 4)]),
    )
    .unwrap();
}

#[test]
fn verifier_rejects_missing_extra_and_resized_files() {
    let missing = Directory::new();
    std::fs::write(missing.path().join("index.html"), "abc").unwrap();
    let error = verify_materialized(
        missing.path(),
        &contents(&[("index.html", 3), ("shared/one.txt", 4)]),
    )
    .unwrap_err();
    assert!(error.to_string().contains("validated files"));

    let extra = Directory::new();
    std::fs::write(extra.path().join("index.html"), "abc").unwrap();
    std::fs::write(extra.path().join("extra.txt"), "x").unwrap();
    assert!(verify_materialized(extra.path(), &contents(&[("index.html", 3)])).is_err());

    let resized = Directory::new();
    std::fs::write(resized.path().join("index.html"), "abcd").unwrap();
    assert!(verify_materialized(resized.path(), &contents(&[("index.html", 3)])).is_err());

    let unexpected_directory = Directory::new();
    std::fs::create_dir(unexpected_directory.path().join("alias")).unwrap();
    std::fs::write(unexpected_directory.path().join("alias/evil.txt"), "x").unwrap();
    assert!(
        verify_materialized(unexpected_directory.path(), &contents(&[("index.html", 3)])).is_err()
    );
}
