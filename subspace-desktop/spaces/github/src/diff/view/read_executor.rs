//! Scheduling blocking diff reads outside the UI executor.

use gpui_kit::{App, AppContext as _, Global, Task};
use subspace_client_fleet::{
    Error, FleetClient,
    diff::{DiffMode, DiffRead},
};

use super::super::model::FileView;
use super::source::{DiffSource, Loaded, comparison, fleet_file, github_file};

pub(super) enum LoadError {
    Message(String),
    Fleet(Error),
}

pub(super) enum PreparedDiff {
    GitHub {
        base_sha: String,
        head_sha: String,
        total: u32,
        files: Vec<FileView>,
    },
    Fleet {
        fingerprint: String,
        comparison: String,
        unstable: bool,
        total: u32,
        files: Vec<FileView>,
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
    Ok(prepare_diff(loaded, mode))
}

fn prepare_diff(loaded: Loaded, mode: DiffMode) -> PreparedDiff {
    match loaded {
        Loaded::GitHub(diff) => PreparedDiff::GitHub {
            base_sha: diff.base_sha,
            head_sha: diff.head_sha,
            total: diff.total,
            files: diff.files.into_iter().map(github_file).collect(),
        },
        Loaded::Fleet(diff) => {
            let comparison = comparison(&diff, mode);
            PreparedDiff::Fleet {
                fingerprint: diff.fingerprint,
                comparison,
                unstable: diff.unstable,
                total: diff.total,
                files: diff.files.into_iter().map(fleet_file).collect(),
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
