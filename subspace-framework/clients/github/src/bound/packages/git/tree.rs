use std::collections::{BTreeMap, BTreeSet};

use subspace_core::http::Error;

use super::{Checkout, failed, paths, process::Git};
use crate::validate;

mod metadata;
pub(super) use metadata::preflight;
mod verify;
pub(super) use verify::verify_materialized;

const FILE_BYTES: u64 = 32 * 1024 * 1024;
const TOTAL_BYTES: u64 = 256 * 1024 * 1024;
const ENTRY_COUNT: usize = 10_000;
#[cfg(test)]
const TREE_FIELDS: usize = 4;
const PATH_FIELDS: usize = 3;
const MAX_RELATIVE_PATH_BYTES: usize = 1024;
const MAX_COMPONENT_BYTES: usize = 255;
const MAX_DEPTH: usize = 32;

/// One path-only `ls-tree -r -z` record: the six-character mode, a space,
/// `blob`, a space, a 40- or 64-hex object id, a tab, the full
/// repository-relative path, and NUL. The bound keeps room for the size field
/// used by the test-only `-l` parser, so both parsers share one conservative
/// bound. The path bound is the same full-path bound that [`paths::folder`]
/// enforces, so the selected folder prefix is included.
const TREE_RECORD_BYTES: u64 = 6 + 1 + 4 + 1 + 64 + 1 + 20 + 1 + paths::MAX_PATH_BYTES as u64 + 1;
/// Cover every documented entry and path, plus one record so validation can
/// report the first over-limit entry rather than a failed pipe.
const TREE_LISTING_BYTES: u64 = (ENTRY_COUNT as u64 + 1) * TREE_RECORD_BYTES;

#[derive(Clone, Debug)]
pub(super) struct File {
    size: u64,
    mode: String,
    object: String,
}

#[derive(Debug)]
pub(super) struct Contents {
    files: BTreeMap<String, File>,
    directories: BTreeSet<String>,
}

/// Compare the path-only pinned Git listing with the authenticated tree
/// metadata. No `-l` size lookup is used here: sizes were already checked by
/// [`preflight`] before any blob is acquired.
pub(super) fn validate_git(
    git: &Git<'_>,
    request: &Checkout<'_>,
    expected: &Contents,
) -> Result<(), Error> {
    let path = format!(":(literal){}/", request.folder);
    let bytes = git.run_with_stdout(
        &["ls-tree", "-r", "-z", request.commit, "--", &path],
        TREE_LISTING_BYTES,
    )?;
    compare_listing(&bytes, request.folder, expected)
}

fn compare_listing(bytes: &[u8], folder: &str, expected: &Contents) -> Result<(), Error> {
    let prefix = format!("{folder}/");
    let mut seen = BTreeSet::new();
    for record in bytes.split(|byte| *byte == 0).filter(|row| !row.is_empty()) {
        let relative = listed_file(record, &prefix, expected)?;
        if !seen.insert(relative) {
            return Err(metadata_mismatch());
        }
    }
    if seen.len() != expected.files.len() {
        return Err(metadata_mismatch());
    }
    Ok(())
}

fn listed_file<'a>(record: &'a [u8], prefix: &str, expected: &Contents) -> Result<&'a str, Error> {
    let row = std::str::from_utf8(record).map_err(|_| unsafe_tree())?;
    let (header, path) = row.split_once('\t').ok_or_else(unsafe_tree)?;
    let fields = header.split_whitespace().collect::<Vec<_>>();
    if fields.len() != PATH_FIELDS
        || !matches!(fields[0], "100644" | "100755")
        || fields[1] != "blob"
        || !path.starts_with(prefix)
        || !object_sha(fields[2])
    {
        return Err(unsafe_tree());
    }
    let relative = &path[prefix.len()..];
    let file = expected.files.get(relative).ok_or_else(metadata_mismatch)?;
    if file.mode != fields[0] || !file.object.eq_ignore_ascii_case(fields[2]) {
        return Err(metadata_mismatch());
    }
    Ok(relative)
}

#[cfg(test)]
pub(super) fn local_contents(git: &Git<'_>, request: &Checkout<'_>) -> Result<Contents, Error> {
    let path = format!(":(literal){}/", request.folder);
    let bytes = git.run(&["ls-tree", "-r", "-z", "-l", request.commit, "--", &path])?;
    parse_contents(&bytes, request.folder)
}

/// Validate every ancestor with path-only `ls-tree` and return the selected
/// folder's tree object. This reads tree metadata only, never a blob.
pub(super) fn validate_ancestors(git: &Git<'_>, request: &Checkout<'_>) -> Result<String, Error> {
    let mut prefix = String::new();
    let mut tree = String::new();
    for component in request.folder.split('/') {
        if !prefix.is_empty() {
            prefix.push('/');
        }
        prefix.push_str(component);
        let literal = format!(":(literal){prefix}");
        let bytes = git.run(&["ls-tree", "-z", request.commit, "--", &literal])?;
        let row = std::str::from_utf8(&bytes).map_err(|_| failed())?;
        let (header, path) = row
            .trim_end_matches('\0')
            .split_once('\t')
            .ok_or_else(unsafe_tree)?;
        let fields = header.split_whitespace().collect::<Vec<_>>();
        if fields.len() != PATH_FIELDS
            || fields[0] != "040000"
            || fields[1] != "tree"
            || !object_sha(fields[2])
            || path != prefix
        {
            return Err(unsafe_tree());
        }
        tree = fields[2].to_owned();
    }
    Ok(tree)
}

#[derive(Default)]
struct Builder {
    names: Names,
    files: BTreeMap<String, File>,
    total: u64,
}

impl Builder {
    fn add(&mut self, relative: &str, mode: &str, object: &str, size: u64) -> Result<(), Error> {
        self.names.add(relative)?;
        self.total = self.total.saturating_add(size);
        if size > FILE_BYTES || self.total > TOTAL_BYTES || self.names.0.len() > ENTRY_COUNT {
            return Err(limits_exceeded());
        }
        self.files.insert(
            relative.to_owned(),
            File {
                size,
                mode: mode.to_owned(),
                object: object.to_owned(),
            },
        );
        Ok(())
    }

    fn finish(self) -> Result<Contents, Error> {
        if self.files.is_empty() {
            return Err(no_files());
        }
        let directories = self
            .names
            .0
            .values()
            .filter(|(_, directory)| *directory)
            .map(|(spelling, _)| spelling.clone())
            .collect();
        Ok(Contents {
            files: self.files,
            directories,
        })
    }
}

#[cfg(test)]
fn parse_contents(bytes: &[u8], folder: &str) -> Result<Contents, Error> {
    let mut builder = Builder::default();
    let prefix = format!("{folder}/");
    for record in bytes.split(|byte| *byte == 0).filter(|row| !row.is_empty()) {
        let row = std::str::from_utf8(record).map_err(|_| unsafe_tree())?;
        let (header, path) = row.split_once('\t').ok_or_else(unsafe_tree)?;
        let fields = header.split_whitespace().collect::<Vec<_>>();
        if fields.len() != TREE_FIELDS
            || !matches!(fields[0], "100644" | "100755")
            || fields[1] != "blob"
            || !path.starts_with(&prefix)
        {
            return Err(unsafe_tree());
        }
        paths::folder(path)?;
        let size = fields[3].parse::<u64>().map_err(|_| unsafe_tree())?;
        builder.add(&path[prefix.len()..], fields[0], fields[2], size)?;
    }
    builder.finish()
}

#[derive(Default)]
struct Names(BTreeMap<String, (String, bool)>);

impl Names {
    fn add(&mut self, path: &str) -> Result<(), Error> {
        // The installer accepts portable ASCII names only. Check before Git
        // writes so Unicode normalization cannot hide an unsupported entry.
        let parts = path.split('/').collect::<Vec<_>>();
        if !portable(path, &parts) {
            return Err(unsafe_tree());
        }
        for end in 1..=parts.len() {
            let spelling = parts[..end].join("/");
            let key = spelling.to_ascii_lowercase();
            let directory = end < parts.len();
            if let Some((old, old_directory)) = self.0.get(&key) {
                if *old != spelling || !old_directory || !directory {
                    return Err(validate::invalid(
                        "The selected Git folder has duplicate or platform-colliding paths. Select a package with unique portable paths.",
                    ));
                }
            } else {
                self.0.insert(key, (spelling, directory));
            }
        }
        Ok(())
    }
}

fn portable(path: &str, parts: &[&str]) -> bool {
    path.len() <= MAX_RELATIVE_PATH_BYTES
        && parts.len() <= MAX_DEPTH
        && parts.iter().all(|part| part.len() <= MAX_COMPONENT_BYTES)
        && path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/ -_.@()+,[]{}".contains(&byte))
}

pub(super) fn object_sha(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn limits_exceeded() -> Error {
    validate::invalid(
        "The selected Git folder exceeds the package limits: 32 MiB per file, 256 MiB total, or 10,000 entries. Select a smaller folder or a built release ZIP.",
    )
}

fn no_files() -> Error {
    validate::invalid("The selected Git folder contains no package files.")
}

pub(super) fn metadata_mismatch() -> Error {
    validate::invalid(
        "The pinned Git tree does not match the authenticated repository metadata. Select the source again or use a release ZIP.",
    )
}

fn unsafe_tree() -> Error {
    validate::invalid(
        "The selected Git folder or a path ancestor is missing, is a symlink or submodule, or contains an unsafe path. Select a folder containing only ordinary files and directories.",
    )
}

#[cfg(test)]
mod tests {
    use super::{
        Contents, ENTRY_COUNT, File, MAX_COMPONENT_BYTES, MAX_RELATIVE_PATH_BYTES,
        TREE_LISTING_BYTES, compare_listing, parse_contents, paths,
    };

    fn rows(count: usize, size: u64) -> Vec<u8> {
        (0..count)
            .map(|ix| format!("100644 blob {} {size}\tboard/file-{ix}\0", "a".repeat(40)))
            .collect::<String>()
            .into_bytes()
    }

    #[test]
    fn content_budget_rejects_file_size_total_bytes_and_entry_count_before_checkout() {
        assert!(parse_contents(&rows(1, 33_554_432), "board").is_ok());
        assert!(parse_contents(&rows(1, 33_554_433), "board").is_err());
        assert!(parse_contents(&rows(8, 33_554_432), "board").is_ok());
        assert!(parse_contents(&rows(9, 33_554_432), "board").is_err());
        assert!(parse_contents(&rows(10_000, 1), "board").is_ok());
        assert!(parse_contents(&rows(10_001, 1), "board").is_err());
    }

    #[test]
    fn listing_bound_includes_a_long_selected_folder_prefix() {
        let folder = (0..12)
            .map(|_| "f".repeat(254))
            .chain(std::iter::once("f".repeat(12)))
            .collect::<Vec<_>>()
            .join("/");
        let relative = format!(
            "{}/{}/{}/{}",
            "a".repeat(MAX_COMPONENT_BYTES),
            "a".repeat(MAX_COMPONENT_BYTES),
            "a".repeat(MAX_COMPONENT_BYTES),
            "b".repeat(MAX_COMPONENT_BYTES)
        );
        assert!(relative.len() <= MAX_RELATIVE_PATH_BYTES);
        let widest = format!("{folder}/{relative}");
        assert_eq!(widest.len(), paths::MAX_PATH_BYTES);
        assert!(
            parse_contents(
                format!("100644 blob {} 1\t{widest}\0", "a".repeat(40)).as_bytes(),
                &folder
            )
            .is_ok()
        );
        let row = format!("100644 blob {} 1\t{widest}\0", "a".repeat(40));
        let rows = row.repeat(ENTRY_COUNT);
        assert!(rows.len() as u64 <= TREE_LISTING_BYTES);
    }

    #[test]
    fn selected_entry_budget_counts_directory_prefixes_before_checkout() {
        let rows = (0..5001)
            .map(|ix| {
                format!(
                    "100644 blob {} 1\tboard/directory-{ix}/asset\0",
                    "a".repeat(40)
                )
            })
            .collect::<Vec<_>>();
        assert!(parse_contents(rows[..5000].concat().as_bytes(), "board").is_ok());
        let error = parse_contents(rows.concat().as_bytes(), "board").unwrap_err();
        assert!(error.to_string().contains("10,000 entries"));
    }

    fn contents(files: &[(&str, &str, &str)]) -> Contents {
        let mut expected = std::collections::BTreeMap::new();
        let mut directories = std::collections::BTreeSet::new();
        for (path, mode, object) in files {
            expected.insert(
                (*path).to_owned(),
                File {
                    size: 1,
                    mode: (*mode).to_owned(),
                    object: (*object).to_owned(),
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
    fn path_only_listing_matches_the_preflight_tree() {
        let one = "a".repeat(40);
        let two = "b".repeat(40);
        let listing = format!(
            "100644 blob {one}\tboard/index.html\0100755 blob {two}\tboard/shared/run.sh\0"
        );
        let expected = contents(&[
            ("index.html", "100644", &one),
            ("shared/run.sh", "100755", &two),
        ]);
        compare_listing(listing.as_bytes(), "board", &expected).unwrap();
    }

    #[test]
    fn path_only_listing_mismatch_fails_closed() {
        let one = "a".repeat(40);
        let listing = format!("100644 blob {one}\tboard/index.html\0");
        for expected in [
            contents(&[]),
            contents(&[("index.html", "100755", &one)]),
            contents(&[("index.html", "100644", &"b".repeat(40))]),
            contents(&[
                ("index.html", "100644", &one),
                ("extra.txt", "100644", &one),
            ]),
        ] {
            assert!(compare_listing(listing.as_bytes(), "board", &expected).is_err());
        }
    }

    fn named_rows(paths: &[&str]) -> Vec<u8> {
        paths
            .iter()
            .map(|path| format!("100644 blob {} 1\t{path}\0", "a".repeat(40)))
            .collect::<String>()
            .into_bytes()
    }

    #[test]
    fn case_colliding_git_index_entries_are_rejected_before_materialization() {
        use crate::bound::packages::git::{checkout_with_tool, tests::fixture::Repository};
        use subspace_core::{
            Secret,
            credentials::{Credential, Scheme, Source},
        };

        let mut repo = Repository::new();
        let source = repo.root.join("source");
        repo.run_at(&source, &["config", "core.ignorecase", "false"]);
        repo.add_mode("100644", "boards/web [literal]/A.txt");
        repo.add_mode("100644", "boards/web [literal]/a.txt");
        let listing = repo.run_at(&source, &["ls-tree", "-r", "HEAD"]);
        assert!(listing.contains("/A.txt"));
        assert!(listing.contains("/a.txt"));
        let credential = Credential::new(
            Secret::new("dummy-test-only-case-token"),
            Scheme::Bearer,
            Source::ConfigFile("github.token"),
        );
        let destination = repo.root.join("case-collision");
        let request = repo.request(&credential, &destination, "boards/web [literal]");
        let error = checkout_with_tool(request, Some(repo.git.clone())).unwrap_err();
        assert!(error.to_string().contains("colliding"));
        assert!(!destination.join("boards").exists());
    }

    #[test]
    fn rejects_case_colliding_files_directories_and_file_directory_conflicts() {
        for paths in [
            ["board/A.txt", "board/a.txt"],
            ["board/A/one.txt", "board/a/two.txt"],
            ["board/A", "board/a/two.txt"],
            ["board/A/one.txt", "board/a"],
            ["board/A.txt", "board/A.txt"],
            ["board/k.txt", "board/\u{212a}.txt"],
        ] {
            assert!(
                parse_contents(&named_rows(&paths), "board").is_err(),
                "{paths:?}"
            );
        }
        assert!(
            parse_contents(
                &named_rows(&["board/shared/one.txt", "board/shared/two.txt"]),
                "board"
            )
            .is_ok()
        );
    }
}
