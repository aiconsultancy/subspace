//! Serialized draft builds and the state that allows a bundle to run.

use std::fs;

use crate::drafts::DraftLock;

use super::input::Manifest;
use super::{Draft, Log, Outcome, failed, keep, owned_output, read_log, read_output};

mod provenance;
use provenance::record_build_success;
pub(crate) use provenance::{WatchStamp, built, stamp, watch_stamp};

/// The largest bundle a draft may run.
const BUNDLE_MAX: u64 = 8 * 1024 * 1024;
const BUILD_STATUS: &str = "build.status";
const BUILD_STATUS_MAX: u64 = 32;
const BUILD_IDENTITY: &str = "build.identity";
const BUILD_IDENTITY_MAX: u64 = 4096;

/// Builds `draft` into `.nsh/out` and keeps the output as its build log.
#[cfg(test)]
pub(crate) fn build(draft: &Draft) -> Outcome {
    build_guarded(draft, || Ok(()))
}

pub(crate) fn build_guarded(
    draft: &Draft,
    mut check: impl FnMut() -> Result<(), String>,
) -> Outcome {
    let _lock = match acquire_build_lock(draft) {
        Ok(lock) => lock,
        Err(reason) => return failed(reason),
    };
    if let Err(reason) = draft.require_current() {
        return failed(reason);
    }
    if let Err(reason) = check() {
        return failed(reason);
    }
    build_locked(draft, &mut check)
}

fn build_locked(draft: &Draft, check: &mut impl FnMut() -> Result<(), String>) -> Outcome {
    if let Err(reason) = begin_build(draft) {
        let outcome = failed(reason);
        record_build_failure(draft, &outcome);
        return outcome;
    }
    let outcome = compile(draft, check);
    if outcome.passed {
        let _ = keep(draft, Log::Build, &outcome);
    } else {
        record_build_failure(draft, &outcome);
    }
    outcome
}

fn compile(draft: &Draft, check: &mut impl FnMut() -> Result<(), String>) -> Outcome {
    let prepared = match super::prepare(draft) {
        Ok(prepared) => prepared,
        Err(reason) => return failed(reason),
    };
    let output = prepared.output.join("out");
    let Some(output) = output.to_str() else {
        return failed("The draft output path is not valid text.".into());
    };
    let outcome = super::run_prepared(&prepared, &["build", ".", "-o", output], check);
    finish_build(draft, &prepared.input.manifest, outcome)
}

pub(super) fn acquire_build_lock(draft: &Draft) -> Result<DraftLock, String> {
    draft.lock_name()
}

pub(super) fn try_build_lock(draft: &Draft) -> Result<Option<DraftLock>, String> {
    draft.try_lock_name()
}

/// States a build can leave behind independently of its output log.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
pub(super) enum BuildStatus {
    Building,
    Passed,
    Failed,
    FailedWithLog,
}

const BUILD_STATUSES: [BuildStatus; 4] = [
    BuildStatus::Building,
    BuildStatus::Passed,
    BuildStatus::Failed,
    BuildStatus::FailedWithLog,
];
const BUILD_STATUS_TEXTS: [&str; 4] = ["building", "passed", "failed", "failed-with-log"];

impl BuildStatus {
    fn text(self) -> &'static str {
        BUILD_STATUS_TEXTS[self as usize]
    }
}

pub(super) fn begin_build(draft: &Draft) -> Result<(), String> {
    let status = write_build_status(draft, BuildStatus::Building);
    let identity = clear_build_identity(draft);
    let outputs = clear_build_outputs(draft);
    status?;
    identity?;
    outputs
}

pub(super) fn finish_build(draft: &Draft, manifest: &Manifest, outcome: Outcome) -> Outcome {
    let outcome = if outcome.passed {
        match manifest
            .require_current(draft)
            .and_then(|()| check_bundle(draft))
        {
            Ok(()) => outcome,
            Err(reason) => Outcome {
                passed: false,
                output: format!("{}\n{reason}", outcome.output),
            },
        }
    } else {
        outcome
    };
    if outcome.passed {
        match record_build_success(draft, manifest) {
            Ok(()) => outcome,
            Err(reason) => Outcome {
                passed: false,
                output: format!("Build passed but could not record its result: {reason}"),
            },
        }
    } else {
        let _ = clear_build_outputs(draft);
        outcome
    }
}

pub(super) fn record_build_failure(draft: &Draft, outcome: &Outcome) {
    let logged = keep(draft, Log::Build, outcome).is_ok();
    let _ = clear_build_identity(draft);
    let status = if logged {
        BuildStatus::FailedWithLog
    } else {
        BuildStatus::Failed
    };
    let _ = write_build_status(draft, status);
}

fn clear_build_outputs(draft: &Draft) -> Result<(), String> {
    let out = owned_output(draft)?.join("out");
    match fs::symlink_metadata(&out) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => {
            Err("The draft's build output is not a plain folder.".into())
        }
        Ok(_) => fs::remove_dir_all(out).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

pub(super) fn write_build_status(draft: &Draft, status: BuildStatus) -> Result<(), String> {
    let output = state_dir(draft)?;
    crate::store::replace(
        &output.join(BUILD_STATUS),
        format!("{}\n", status.text()).as_bytes(),
    )
}

pub(super) fn build_status(draft: &Draft) -> Option<BuildStatus> {
    let text = super::read_state_file(draft, BUILD_STATUS, BUILD_STATUS_MAX)?;
    BUILD_STATUSES
        .into_iter()
        .find(|status| status.text() == text.trim())
}

fn clear_build_identity(draft: &Draft) -> Result<(), String> {
    let path = state_dir(draft)?.join(BUILD_IDENTITY);
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            Err("The draft build identity is not a plain file.".into())
        }
        Ok(_) => fs::remove_file(path).map_err(|error| error.to_string()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

fn state_dir(draft: &Draft) -> Result<std::path::PathBuf, String> {
    super::app_state_dir(draft)
}

pub(super) fn check_bundle(draft: &Draft) -> Result<(), String> {
    let (_, meta) = super::output_file(&draft.dir, &["out", "bundle.js"])
        .ok_or("nsh reported success without producing bundle.js.")?;
    if meta.len() > BUNDLE_MAX {
        return Err("The draft's bundle is too large to run.".into());
    }
    read_output(draft, &["out", "bundle.js"], BUNDLE_MAX)
        .ok_or("The draft's bundle cannot be read.")?;
    let (_, meta) = super::output_file(&draft.dir, &["out", "bundle.js.map"])
        .ok_or("The build has no readable source map.")?;
    if meta.len() > BUNDLE_MAX {
        return Err("The draft's source map is too large to validate.".into());
    }
    let map = read_output(draft, &["out", "bundle.js.map"], BUNDLE_MAX)
        .ok_or("The build source map cannot be read.")?;
    super::source_map::validate(draft, &map)
}

pub(crate) fn failed_build(draft: &Draft) -> Option<String> {
    let _lock = match try_build_lock(draft) {
        Ok(Some(lock)) => lock,
        // A build owns the draft-name lock while replacing its output. Its
        // current state is not a failure and must not hide a last good build.
        Ok(None) => return None,
        Err(reason) => return Some(reason),
    };
    if let Err(reason) = draft.require_current() {
        return Some(reason);
    }
    match build_status(draft) {
        Some(BuildStatus::FailedWithLog) => {
            let log = read_log(draft, Log::Build);
            Some(
                log.strip_prefix("Build failed")
                    .map(|output| output.trim_start().to_owned())
                    .unwrap_or_else(|| "The last build failed.".into()),
            )
        }
        Some(BuildStatus::Failed) => Some("The last build failed.".into()),
        Some(BuildStatus::Building) => Some("The last build did not finish.".into()),
        Some(BuildStatus::Passed) | None => None,
    }
}
