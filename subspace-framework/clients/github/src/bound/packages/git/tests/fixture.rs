use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

use subspace_core::{credentials::Credential, path::find_tool};

use super::super::Checkout;

static NEXT: AtomicU64 = AtomicU64::new(0);

pub(in crate::bound::packages::git) struct Repository {
    pub root: PathBuf,
    pub git: PathBuf,
    pub pinned: String,
    bare: PathBuf,
    source: PathBuf,
}

impl Repository {
    pub fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "subspace-github-sparse-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).unwrap();
        let mut repo = Self {
            source: root.join("source"),
            bare: root.join("bare.git"),
            git: find_tool("git").unwrap(),
            root,
            pinned: String::new(),
        };
        repo.run_at(
            &repo.root,
            &[
                "init",
                "--template=",
                "--initial-branch=main",
                repo.source.to_str().unwrap(),
            ],
        );
        repo.populate();
        repo.pinned = repo
            .run_at(&repo.source, &["rev-parse", "HEAD"])
            .trim()
            .into();
        repo.publish();
        repo.advance();
        repo
    }

    fn populate(&self) {
        std::fs::create_dir_all(self.source.join("boards/web [literal]")).unwrap();
        std::fs::create_dir_all(self.source.join("boards/other")).unwrap();
        std::fs::write(
            self.source.join("boards/web [literal]/index.html"),
            "pinned board\n",
        )
        .unwrap();
        std::fs::write(self.source.join("boards/other/index.html"), "not selected").unwrap();
        std::fs::write(self.source.join("unrelated.txt"), "not selected").unwrap();
        std::fs::write(
            self.source.join(".gitattributes"),
            "*.html text eol=crlf working-tree-encoding=UTF-16 filter=lfs ident\n",
        )
        .unwrap();
        // Write ordinary UTF-8 blobs even though the fixture's committed
        // attributes try to transform them on a consuming checkout.
        std::fs::create_dir_all(self.source.join(".git/info")).unwrap();
        std::fs::write(
            self.source.join(".git/info/attributes"),
            "*.html -working-tree-encoding -text -filter\n",
        )
        .unwrap();
        self.commit();
    }

    fn publish(&self) {
        self.run_at(
            &self.root,
            &[
                "clone",
                "--bare",
                "--template=",
                self.source.to_str().unwrap(),
                self.bare.to_str().unwrap(),
            ],
        );
        self.run_at(&self.bare, &["config", "uploadpack.allowFilter", "true"]);
        self.run_at(
            &self.bare,
            &["config", "uploadpack.allowAnySHA1InWant", "true"],
        );
    }

    pub fn disable_filter(&self) {
        self.run_at(&self.bare, &["config", "uploadpack.allowFilter", "false"]);
    }

    fn advance(&self) {
        std::fs::write(
            self.source.join("boards/web [literal]/index.html"),
            "moving branch\n",
        )
        .unwrap();
        self.commit();
        self.run_at(
            &self.source,
            &["push", self.bare.to_str().unwrap(), "HEAD:refs/heads/main"],
        );
    }

    pub fn request<'a>(
        &'a self,
        credential: &'a Credential,
        destination: &'a Path,
        folder: &'a str,
    ) -> Checkout<'a> {
        Checkout {
            credential,
            destination,
            commit: &self.pinned,
            folder,
            remote: url::Url::from_file_path(&self.bare).unwrap().to_string(),
            local_test: true,
        }
    }

    pub fn run_at(&self, directory: &Path, args: &[&str]) -> String {
        let output = Command::new(&self.git)
            .args(args)
            .current_dir(directory)
            .env_clear()
            .envs(super::super::environment::inherited())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", super::super::environment::null_file())
            .env("GIT_CONFIG_SYSTEM", super::super::environment::null_file())
            .env("GIT_AUTHOR_NAME", "Test fixture")
            .env("GIT_AUTHOR_EMAIL", "fixture@example.test")
            .env("GIT_COMMITTER_NAME", "Test fixture")
            .env("GIT_COMMITTER_EMAIL", "fixture@example.test")
            .output()
            .unwrap();
        assert!(output.status.success(), "fixture Git operation failed");
        String::from_utf8(output.stdout).unwrap()
    }

    fn commit(&self) {
        self.run_at(&self.source, &["add", "."]);
        self.run_at(
            &self.source,
            &[
                "-c",
                "core.hooksPath=",
                "-c",
                "commit.gpgSign=false",
                "commit",
                "-m",
                "test fixture",
            ],
        );
    }

    pub fn add_mode(&mut self, mode: &str, path: &str) {
        let object = self.run_at(
            &self.source,
            &["rev-parse", "HEAD:boards/web [literal]/index.html"],
        );
        let object = if mode == "160000" {
            self.pinned.clone()
        } else {
            object.trim().into()
        };
        self.run_at(
            &self.source,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("{mode},{object},{path}"),
            ],
        );
        self.run_at(
            &self.source,
            &[
                "-c",
                "commit.gpgSign=false",
                "commit",
                "-m",
                "unsafe tree fixture",
            ],
        );
        self.pinned = self
            .run_at(&self.source, &["rev-parse", "HEAD"])
            .trim()
            .into();
        self.run_at(
            &self.source,
            &["push", self.bare.to_str().unwrap(), "HEAD:refs/heads/main"],
        );
    }
}

impl Drop for Repository {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}
