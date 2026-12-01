#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use serde_json::json;

use crate::tests::{client, serve, token};

use super::super::{Expected, checkout_with_contents};
use super::credential;
use super::fixture::Repository;

struct Trees {
    pinned: String,
    root: String,
    boards: String,
    folder: String,
    blob: String,
    size: u64,
}

fn sha(repo: &Repository, spec: &str) -> String {
    repo.run_at(&repo.root.join("source"), &["rev-parse", spec])
        .trim()
        .to_owned()
}

fn fixture_trees(repo: &Repository) -> Trees {
    let pinned = repo.pinned.clone();
    let root = sha(repo, &format!("{pinned}^{{tree}}"));
    let boards = sha(repo, &format!("{pinned}:boards"));
    let folder = sha(repo, &format!("{pinned}:boards/web [literal]"));
    let blob = sha(repo, &format!("{pinned}:boards/web [literal]/index.html"));
    let size = repo
        .run_at(&repo.root.join("source"), &["cat-file", "-s", &blob])
        .trim()
        .parse()
        .unwrap();
    Trees {
        pinned,
        root,
        boards,
        folder,
        blob,
        size,
    }
}

fn sentinel_tool(repo: &Repository, sentinel: &Path, trees: &Trees) -> PathBuf {
    let tool = repo.root.join("fake-git");
    std::fs::write(
        &tool,
        format!(
            "#!/bin/sh\ntouch '{}'\ncase \"$*\" in\n  *':(literal)boards/web [literal]'*) printf '040000 tree {}\\tboards/web [literal]\\0' ;;\n  *':(literal)boards'*) printf '040000 tree {}\\tboards\\0' ;;\n  *) exit 0 ;;\nesac\n",
            sentinel.display(),
            trees.folder,
            trees.boards,
        ),
    )
    .unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o700)).unwrap();
    tool
}

struct Replies {
    commit_path: String,
    root_path: String,
    boards_path: String,
    folder_path: String,
    commit: String,
    root: String,
    boards: String,
    folder: String,
}

fn ordering_replies(trees: &Trees) -> Replies {
    let Trees {
        pinned,
        root,
        boards,
        folder,
        blob,
        size,
    } = trees;
    Replies {
        commit_path: format!("GET /repos/acme/board/commits/{pinned} "),
        root_path: format!("GET /repos/acme/board/git/trees/{root} "),
        boards_path: format!("GET /repos/acme/board/git/trees/{boards} "),
        folder_path: format!("GET /repos/acme/board/git/trees/{folder}?recursive=1 "),
        commit: json!({"sha": pinned, "commit": {"tree": {"sha": root}}}).to_string(),
        root: json!({
            "sha": root,
            "truncated": false,
            "tree": [{"path": "boards", "mode": "040000", "type": "tree", "sha": boards}],
        })
        .to_string(),
        boards: json!({
            "sha": boards,
            "truncated": false,
            "tree": [{"path": "web [literal]", "mode": "040000", "type": "tree", "sha": folder}],
        })
        .to_string(),
        folder: json!({
            "sha": folder,
            "truncated": false,
            "tree": [{"path": "index.html", "mode": "100644", "type": "blob", "sha": blob, "size": size}],
        })
        .to_string(),
    }
}

fn ordering_server(trees: &Trees, sentinel: PathBuf) -> (String, Arc<AtomicBool>, Arc<AtomicBool>) {
    let replies = ordering_replies(trees);
    let ordered = Arc::new(AtomicBool::new(true));
    let ordered_seen = ordered.clone();
    let preflight_seen = Arc::new(AtomicBool::new(false));
    let preflight_handler = preflight_seen.clone();
    let url = serve(Arc::new(move |request| {
        let line = request.line();
        if line.starts_with("POST /graphql") {
            return (
                200,
                json!({"data":{"viewer":{"id":"U_test","login":"test-user"}}}).to_string(),
            );
        }
        if sentinel.exists() {
            ordered_seen.store(false, Ordering::SeqCst);
        }
        preflight_handler.store(true, Ordering::SeqCst);
        if line.starts_with(&replies.commit_path) {
            return (200, replies.commit.clone());
        }
        if line.starts_with(&replies.root_path) {
            return (200, replies.root.clone());
        }
        if line.starts_with(&replies.boards_path) {
            return (200, replies.boards.clone());
        }
        if line.starts_with(&replies.folder_path) {
            return (200, replies.folder.clone());
        }
        panic!("unexpected preflight request: {line}");
    }));
    (url, ordered, preflight_seen)
}

#[test]
fn api_preflight_completes_before_the_git_tool_starts() {
    let repo = Repository::new();
    let trees = fixture_trees(&repo);
    let sentinel = repo.root.join("fake-git-invoked");
    let tool = sentinel_tool(&repo, &sentinel, &trees);
    let (url, ordered, preflight_seen) = ordering_server(&trees, sentinel.clone());
    let token = token("dummy-test-only-token");
    let bound = client(url, &token).bind_read("test-user").unwrap();
    let credential = credential();
    let destination = repo.root.join("api-order");
    let result = checkout_with_contents(
        repo.request(&credential, &destination, "boards/web [literal]"),
        Some(tool),
        Expected::Api {
            bound: &bound,
            repository: "acme/board",
        },
    );
    assert!(result.is_err());
    assert!(preflight_seen.load(Ordering::SeqCst));
    assert!(
        ordered.load(Ordering::SeqCst),
        "Git started before preflight"
    );
    assert!(sentinel.exists());
}
