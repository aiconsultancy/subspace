//! Records and verifies the identity and bytes of a successful draft build.

use std::fs;

use serde::{Deserialize, Serialize};
use sha2::Digest as _;
use subspace_tsx_system::Tier;

use crate::drafts::DraftLock;
use crate::grant::Identity;
use crate::toolchain::input::Manifest;
use crate::toolchain::{Built, Draft, Log, output_file, read_state_file};

use super::{
    BUILD_IDENTITY, BUILD_IDENTITY_MAX, BUILD_STATUS, BUNDLE_MAX, BuildStatus, state_dir,
    try_build_lock,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct BuildIdentity {
    install: String,
    manifest_revision: String,
    declared: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct BuildRecord {
    identity: BuildIdentity,
    bundle_sha256: String,
}

pub(crate) enum WatchStamp {
    Busy,
    Current(String),
    Unavailable(String),
}

#[derive(Debug)]
pub(crate) enum BuiltError {
    Busy,
    Failed {
        reason: String,
        stamp: Option<String>,
    },
}

impl BuiltError {
    pub(crate) fn is_busy(&self) -> bool {
        matches!(self, Self::Busy)
    }

    pub(crate) fn stamp(&self) -> Option<String> {
        match self {
            Self::Busy => None,
            Self::Failed { stamp, .. } => stamp.clone(),
        }
    }
}

impl std::fmt::Display for BuiltError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Busy => formatter.write_str("Another build of this draft is in progress."),
            Self::Failed { reason, .. } => formatter.write_str(reason),
        }
    }
}

impl Built {
    /// The stamp is read while this build still owns its name lock.
    pub(crate) fn watch_stamp(&self, draft: &Draft) -> Option<String> {
        if self.identity.install != draft.identity.install {
            return None;
        }
        current_stamp(draft).ok()
    }
}

impl BuildIdentity {
    fn read_current(draft: &Draft) -> Result<Self, String> {
        let manifest = Manifest::read(&draft.dir, &draft.identity.app_id)?;
        Self::from_manifest(draft, &manifest)
    }

    fn from_manifest(draft: &Draft, manifest: &Manifest) -> Result<Self, String> {
        let manifest = manifest.text();
        let value: serde_json::Value =
            serde_json::from_str(manifest).map_err(|error| error.to_string())?;
        let names = value["capabilities"]["host"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(serde_json::Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let declared = Identity::declared_tiers(&names)
            .into_iter()
            .map(|tier| tier.host_name().to_owned())
            .collect();
        Ok(Self {
            install: draft.identity.install.clone(),
            manifest_revision: crate::drafts::manifest_revision(manifest),
            declared,
        })
    }

    fn identity(&self, draft: &Draft) -> Identity {
        Identity {
            declared: Tier::ALL
                .into_iter()
                .filter(|tier| self.declared.iter().any(|name| name == tier.host_name()))
                .collect(),
            ..draft.identity.clone()
        }
    }
}

pub(super) fn record_build_success(draft: &Draft, manifest: &Manifest) -> Result<(), String> {
    manifest.require_current(draft)?;
    let identity = BuildIdentity::from_manifest(draft, manifest)?;
    let source = super::read_output(draft, &["out", "bundle.js"], BUNDLE_MAX)
        .ok_or("The draft's bundle cannot be read for its build record.")?;
    let record = BuildRecord {
        identity,
        bundle_sha256: hex::encode(sha2::Sha256::digest(source.as_bytes())),
    };
    let text = serde_json::to_vec(&record).map_err(|error| error.to_string())?;
    let dir = state_dir(draft)?;
    crate::store::replace(&dir.join(BUILD_IDENTITY), &text)?;
    manifest.require_current(draft)?;
    super::write_build_status(draft, BuildStatus::Passed)
}

pub(crate) fn built(draft: &Draft) -> Result<Built, BuiltError> {
    let lock = try_build_lock(draft).map_err(|reason| BuiltError::Failed {
        reason,
        stamp: None,
    })?;
    let Some(lock) = lock else {
        return Err(BuiltError::Busy);
    };
    let stamp = current_stamp(draft).ok();
    draft
        .require_current()
        .and_then(|()| built_locked(draft, lock))
        .map_err(|reason| BuiltError::Failed { reason, stamp })
}

fn built_locked(draft: &Draft, lock: DraftLock) -> Result<Built, String> {
    if super::build_status(draft) != Some(BuildStatus::Passed) {
        return Err("The draft has no recorded successful build.".into());
    }
    let recorded = read_build_record(draft)?;
    let current = BuildIdentity::read_current(draft)?;
    if recorded.identity != current {
        return Err("The draft manifest changed after its last successful build.".into());
    }
    let (_, meta) = output_file(&draft.dir, &["out", "bundle.js"])
        .ok_or_else(|| "The draft has not been built. Use Run to build it.".to_owned())?;
    if meta.len() > BUNDLE_MAX {
        return Err("The draft's bundle is too large to run.".into());
    }
    super::check_bundle(draft)?;
    let source = super::read_output(draft, &["out", "bundle.js"], BUNDLE_MAX)
        .ok_or("The draft's bundle cannot be read.")?;
    let sha256 = hex::encode(sha2::Sha256::digest(source.as_bytes()));
    if sha256 != recorded.bundle_sha256 {
        return Err("The draft bundle changed after its last successful build.".into());
    }
    Ok(Built {
        sha256,
        source,
        source_map: super::read_output(draft, &["out", "bundle.js.map"], BUNDLE_MAX),
        identity: current.identity(draft),
        _lock: lock,
    })
}

fn read_build_record(draft: &Draft) -> Result<BuildRecord, String> {
    let text = read_state_file(draft, BUILD_IDENTITY, BUILD_IDENTITY_MAX)
        .ok_or("The draft has no recorded build provenance.")?;
    serde_json::from_str(&text).map_err(|error| format!("The build provenance is invalid: {error}"))
}

pub(crate) fn stamp(draft: &Draft) -> Option<String> {
    match watch_stamp(draft) {
        WatchStamp::Current(stamp) => Some(stamp),
        WatchStamp::Busy | WatchStamp::Unavailable(_) => None,
    }
}

pub(crate) fn watch_stamp(draft: &Draft) -> WatchStamp {
    let _lock = match try_build_lock(draft) {
        Ok(Some(lock)) => lock,
        Ok(None) => return WatchStamp::Busy,
        Err(reason) => return WatchStamp::Unavailable(reason),
    };
    match current_stamp(draft) {
        Ok(stamp) => WatchStamp::Current(stamp),
        Err(reason) => WatchStamp::Unavailable(reason),
    }
}

fn current_stamp(draft: &Draft) -> Result<String, String> {
    draft.require_current()?;
    let identity = BuildIdentity::read_current(draft)?;
    let bundle = bundle_stamp(draft)?;
    let state_dir = crate::toolchain::read_state_dir(draft)?;
    let build_log = state_file_stamp(&state_dir, Log::Build.file())?;
    let status = state_file_stamp(&state_dir, BUILD_STATUS)?;
    let provenance = read_state_file(draft, BUILD_IDENTITY, BUILD_IDENTITY_MAX).unwrap_or_default();
    Ok(format!(
        "{}:{bundle}:{build_log}:{status}:{provenance}",
        identity.manifest_revision
    ))
}

fn bundle_stamp(draft: &Draft) -> Result<String, String> {
    let Some((_, meta)) = output_file(&draft.dir, &["out", "bundle.js"]) else {
        return Ok("missing".into());
    };
    let modified = meta
        .modified()
        .map_err(|error| format!("Could not inspect the draft bundle: {error}"))?;
    Ok(format!("{}:{modified:?}", meta.len()))
}

fn state_file_stamp(dir: &std::path::Path, file: &str) -> Result<String, String> {
    let path = dir.join(file);
    let meta = match fs::symlink_metadata(&path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok("missing".into()),
        Err(error) => return Err(format!("Could not inspect draft state: {error}")),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("Draft state is not a plain file.".into());
    }
    let modified = meta
        .modified()
        .map_err(|error| format!("Could not inspect draft state: {error}"))?;
    Ok(format!("{}:{modified:?}", meta.len()))
}
