//! Scheduling blocking diff reads outside the UI executor.

use gpui_kit::{App, AppContext as _, Global, Task};
use subspace_client_fleet::{
    Error, FleetClient,
    diff::{DiffMode, DiffRead},
};

use super::super::model::FileView;
use super::DiffView;
use super::source::{DiffSource, Loaded, comparison, fleet_file, github_file};

pub(super) enum LoadError {
    Message(String),
    Fleet(Error),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum LoadedRevision {
    None,
    GitHub { base_sha: String, head_sha: String },
    Fleet { fingerprint: String },
}

impl LoadedRevision {
    pub(super) fn for_view(view: &DiffView) -> Self {
        if !view.loaded {
            return Self::None;
        }
        match &view.source {
            DiffSource::GitHub(_) => Self::GitHub {
                base_sha: view.base_sha.clone(),
                head_sha: view.head_sha.clone(),
            },
            DiffSource::Fleet(_) => view
                .fleet
                .fingerprint
                .clone()
                .map_or(Self::None, |fingerprint| Self::Fleet { fingerprint }),
        }
    }
}

pub(super) enum PreparedDiff {
    GitHub {
        base_sha: String,
        head_sha: String,
        total: u32,
        files: Option<Vec<FileView>>,
    },
    Fleet {
        fingerprint: String,
        comparison: String,
        unstable: bool,
        total: u32,
        files: Option<Vec<FileView>>,
    },
    Unavailable,
}

pub(super) type ReadResult = Result<PreparedDiff, LoadError>;
pub(super) type ReadWork<T> = Box<dyn FnOnce() -> T + Send>;

/// A diff worker. Tests can supply a runner that leaves the UI scheduler
/// free while an HTTP fixture holds the response.
pub(super) struct ReadExecutor<T>(pub(super) fn(&mut App, ReadWork<T>) -> Task<T>);

impl<T: 'static> Global for ReadExecutor<T> {}

impl<T: Send + 'static> ReadExecutor<T> {
    pub(super) fn start(cx: &mut App, work: ReadWork<T>) -> Task<T> {
        if let Some(&Self(spawn)) = cx.try_global() {
            spawn(cx, work)
        } else {
            cx.background_spawn(async move { work() })
        }
    }
}

pub(super) fn read_diff(
    source: DiffSource,
    mode: DiffMode,
    fleet_client: Option<Result<FleetClient, String>>,
    read: &DiffRead,
    current_revision: &LoadedRevision,
) -> ReadResult {
    let loaded = match source {
        DiffSource::GitHub(source) => source
            .client
            .ok_or_else(|| LoadError::Message("GitHub is not configured.".to_owned()))?
            .diff(&source.login, &source.item.key)
            .map(Loaded::GitHub)
            .map_err(|error| LoadError::Message(error.to_string())),
        DiffSource::Fleet(source) => source
            .load(
                &fleet_client
                    .ok_or_else(|| {
                        LoadError::Message("Fleet connections are unavailable.".to_owned())
                    })?
                    .map_err(LoadError::Message)?,
                mode,
                read,
            )
            .map_err(LoadError::Fleet),
    }?;
    Ok(prepare_diff(loaded, mode, current_revision))
}

fn prepare_diff(loaded: Loaded, mode: DiffMode, current_revision: &LoadedRevision) -> PreparedDiff {
    match loaded {
        Loaded::GitHub(diff) => {
            let unchanged = matches!(
                current_revision,
                LoadedRevision::GitHub { base_sha, head_sha }
                    if *base_sha == diff.base_sha && *head_sha == diff.head_sha
            );
            let files = (!unchanged).then(|| diff.files.into_iter().map(github_file).collect());
            PreparedDiff::GitHub {
                base_sha: diff.base_sha,
                head_sha: diff.head_sha,
                total: diff.total,
                files,
            }
        }
        Loaded::Fleet(diff) => {
            let comparison = comparison(&diff, mode);
            let unchanged = matches!(
                current_revision,
                LoadedRevision::Fleet { fingerprint } if *fingerprint == diff.fingerprint
            );
            let files = (!unchanged).then(|| diff.files.into_iter().map(fleet_file).collect());
            PreparedDiff::Fleet {
                fingerprint: diff.fingerprint,
                comparison,
                unstable: diff.unstable,
                total: diff.total,
                files,
            }
        }
        Loaded::Unavailable => PreparedDiff::Unavailable,
    }
}

pub(super) fn diff_error(error: Error) -> String {
    match error {
        Error::Busy(Some(1)) => "Stargate is busy. Wait 1 second, then select Refresh.".to_owned(),
        Error::Busy(Some(seconds)) => {
            format!("Stargate is busy. Wait {seconds} seconds, then select Refresh.")
        }
        Error::Busy(None) => "Stargate is busy. Select Refresh to try again shortly.".to_owned(),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use subspace_client_fleet::diff::{DiffMode, V1Diff};
    use subspace_framework::client_github::model::{DiffResponse, GhDiffFile, GhFileStatus};

    use super::{Loaded, LoadedRevision, PreparedDiff, prepare_diff};

    #[test]
    fn unchanged_github_refresh_skips_file_parsing() {
        let diff = DiffResponse {
            repo: "org/repo".into(),
            number: 1,
            base_sha: "base1".into(),
            head_sha: "head1".into(),
            total: 1,
            files: vec![GhDiffFile {
                path: "src/lib.rs".into(),
                previous_path: None,
                status: GhFileStatus::Modified,
                additions: 1,
                deletions: 0,
                patch: Some("@@ -1,1 +1,2 @@\n a\n+b".into()),
            }],
        };
        let same = LoadedRevision::GitHub {
            base_sha: "base1".into(),
            head_sha: "head1".into(),
        };
        let PreparedDiff::GitHub { files, .. } =
            prepare_diff(Loaded::GitHub(diff.clone()), DiffMode::Branch, &same)
        else {
            panic!("expected github diff");
        };
        assert!(files.is_none(), "unchanged revision must skip file parsing");

        let PreparedDiff::GitHub { files, .. } = prepare_diff(
            Loaded::GitHub(diff),
            DiffMode::Branch,
            &LoadedRevision::None,
        ) else {
            panic!("expected github diff");
        };
        assert_eq!(files.expect("initial load must parse files").len(), 1);
    }

    #[test]
    fn unchanged_fleet_refresh_skips_file_parsing_while_keeping_metadata() {
        let diff: V1Diff = serde_json::from_value(serde_json::json!({
            "ship": "ship-1",
            "member": "crew-1",
            "mode": "branch",
            "branch": "main",
            "base": null,
            "head": "head1",
            "fingerprint": "fp-1",
            "unstable": true,
            "total": 1,
            "additions": 1,
            "deletions": 0,
            "files": [{
                "path": "src/lib.rs",
                "status": "modified",
                "additions": 1,
                "deletions": 0,
                "binary": false,
                "patch": "@@ -1,1 +1,2 @@\n a\n+b"
            }]
        }))
        .unwrap();
        let same = LoadedRevision::Fleet {
            fingerprint: "fp-1".into(),
        };
        let PreparedDiff::Fleet {
            files, unstable, ..
        } = prepare_diff(Loaded::Fleet(diff), DiffMode::Branch, &same)
        else {
            panic!("expected fleet diff");
        };
        assert!(
            files.is_none(),
            "unchanged fingerprint must skip file parsing"
        );
        assert!(
            unstable,
            "fleet metadata must remain intact for notice settlement"
        );
    }
}
