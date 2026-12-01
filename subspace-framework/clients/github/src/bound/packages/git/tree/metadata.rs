//! Authenticated pinned-tree preflight before Git acquires any blob.

use serde::Deserialize;
use subspace_core::http::Error;

use crate::bound::BoundRead;
use crate::bound::packages::errors::{self, Read};
use crate::validate;

use super::super::paths;
use super::{Builder, Contents, metadata_mismatch, object_sha, unsafe_tree};

/// GitHub truncates recursive tree responses near 7 MB. Accept a small margin
/// and fail closed rather than treating a cut response as complete.
const TREE_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Deserialize)]
struct CommitMetadata {
    sha: String,
    commit: CommitBody,
}

#[derive(Deserialize)]
struct CommitBody {
    tree: TreeRef,
}

#[derive(Deserialize)]
struct TreeRef {
    sha: String,
}

#[derive(Deserialize)]
struct TreeResponse {
    sha: String,
    tree: Vec<TreeEntry>,
    truncated: bool,
}

#[derive(Deserialize)]
struct TreeEntry {
    path: String,
    mode: String,
    #[serde(rename = "type")]
    kind: String,
    sha: String,
    size: Option<u64>,
}

/// Resolve the pinned commit tree, walk the literal folder path through
/// bounded non-recursive metadata, then validate the selected subtree. This
/// completes before any Git network acquisition.
pub(crate) fn preflight(
    bound: &BoundRead,
    repository: &str,
    commit: &str,
    folder: &str,
) -> Result<(String, Contents), Error> {
    let tree = commit_tree(bound, repository, commit)?;
    let tree = folder_tree(bound, repository, tree, folder)?;
    let response = tree_response(bound, repository, &tree, true)?;
    let entries = complete(response, &tree)?;
    Ok((tree, contents(entries, folder)?))
}

fn commit_tree(bound: &BoundRead, repository: &str, commit: &str) -> Result<String, Error> {
    let value: CommitMetadata = bound.package_json(
        &format!("/repos/{repository}/commits/{commit}"),
        Read::REFERENCE,
    )?;
    if !value.sha.eq_ignore_ascii_case(commit) || !object_sha(&value.commit.tree.sha) {
        return Err(metadata_mismatch());
    }
    Ok(value.commit.tree.sha)
}

fn folder_tree(
    bound: &BoundRead,
    repository: &str,
    mut tree: String,
    folder: &str,
) -> Result<String, Error> {
    for component in folder.split('/') {
        let response = tree_response(bound, repository, &tree, false)?;
        if response.truncated {
            return Err(incomplete());
        }
        if !response.sha.eq_ignore_ascii_case(&tree) {
            return Err(metadata_mismatch());
        }
        let entry = response
            .tree
            .into_iter()
            .find(|entry| entry.path == component)
            .ok_or_else(unsafe_tree)?;
        if entry.mode != "040000" || entry.kind != "tree" || !object_sha(&entry.sha) {
            return Err(unsafe_tree());
        }
        tree = entry.sha;
    }
    Ok(tree)
}

fn tree_response(
    bound: &BoundRead,
    repository: &str,
    tree: &str,
    recursive: bool,
) -> Result<TreeResponse, Error> {
    let query = if recursive { "?recursive=1" } else { "" };
    bound.package_json_with_limit(
        &format!("/repos/{repository}/git/trees/{tree}{query}"),
        Read::TREE,
        TREE_RESPONSE_BYTES,
    )
}

fn complete(mut response: TreeResponse, expected: &str) -> Result<Vec<TreeEntry>, Error> {
    if response.truncated {
        return Err(incomplete());
    }
    if !response.sha.eq_ignore_ascii_case(expected) {
        return Err(metadata_mismatch());
    }
    Ok(std::mem::take(&mut response.tree))
}

fn contents(entries: Vec<TreeEntry>, folder: &str) -> Result<Contents, Error> {
    let mut builder = Builder::default();
    for entry in entries {
        paths::folder(&format!("{folder}/{}", entry.path))?;
        match (entry.mode.as_str(), entry.kind.as_str()) {
            ("040000", "tree") => {}
            ("100644" | "100755", "blob") => {
                let size = entry.size.ok_or_else(|| errors::malformed(Read::TREE))?;
                if !object_sha(&entry.sha) {
                    return Err(errors::malformed(Read::TREE));
                }
                builder.add(&entry.path, &entry.mode, &entry.sha, size)?;
            }
            _ => return Err(unsafe_tree()),
        }
    }
    builder.finish()
}

fn incomplete() -> Error {
    validate::invalid(
        "GitHub returned incomplete or truncated tree metadata for the selected folder. Select a smaller folder or a built release ZIP.",
    )
}

#[cfg(test)]
mod tests {
    use super::{TreeEntry, TreeResponse, complete, contents};

    fn blob(path: &str, mode: &str, size: Option<u64>) -> TreeEntry {
        TreeEntry {
            path: path.into(),
            mode: mode.into(),
            kind: "blob".into(),
            sha: "a".repeat(40),
            size,
        }
    }

    fn tree(path: &str) -> TreeEntry {
        TreeEntry {
            path: path.into(),
            mode: "040000".into(),
            kind: "tree".into(),
            sha: "b".repeat(40),
            size: None,
        }
    }

    #[test]
    fn preflight_metadata_builds_sizes_and_directories() {
        let contents = contents(
            vec![
                tree("shared"),
                blob("index.html", "100644", Some(3)),
                blob("shared/run.sh", "100755", Some(4)),
            ],
            "board",
        )
        .unwrap();
        assert_eq!(
            contents
                .files
                .iter()
                .map(|(path, file)| (path.as_str(), file.size, file.mode.as_str()))
                .collect::<Vec<_>>(),
            [("index.html", 3, "100644"), ("shared/run.sh", 4, "100755")]
        );
        assert_eq!(contents.directories.len(), 1);
    }

    #[test]
    fn preflight_rejects_incomplete_and_mismatched_responses() {
        for (truncated, sha) in [(true, "b".repeat(40)), (false, "c".repeat(40))] {
            let response = TreeResponse {
                sha,
                tree: vec![blob("index.html", "100644", Some(1))],
                truncated,
            };
            assert!(complete(response, &"b".repeat(40)).is_err());
        }
        let response = TreeResponse {
            sha: "b".repeat(40),
            tree: vec![blob("index.html", "100644", Some(1))],
            truncated: false,
        };
        assert!(complete(response, &"b".repeat(40)).is_ok());
    }

    #[test]
    fn preflight_rejects_missing_sizes_wrong_types_and_budgets() {
        for entries in [
            vec![blob("index.html", "100644", None)],
            vec![blob("index.html", "120000", Some(1))],
            vec![TreeEntry {
                kind: "commit".into(),
                ..tree("submodule")
            }],
            vec![blob("index.html", "100644", Some(33_554_433))],
            (0..10_001)
                .map(|ix| blob(&format!("file-{ix}"), "100644", Some(1)))
                .collect(),
        ] {
            assert!(contents(entries, "board").is_err());
        }
    }

    #[test]
    fn preflight_rejects_empty_and_colliding_paths() {
        assert!(contents(vec![], "board").is_err());
        assert!(
            contents(
                vec![
                    blob("A.txt", "100644", Some(1)),
                    blob("a.txt", "100644", Some(1))
                ],
                "board"
            )
            .is_err()
        );
    }
}
