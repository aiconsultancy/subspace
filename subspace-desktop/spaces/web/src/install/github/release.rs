use std::path::{Path, PathBuf};

use subspace_framework::client_github::BoundRead;

use super::{DownloadLimit, ManagedSource, files, safe, stage};
use crate::install::archive;

pub(super) struct Choice {
    pub(super) repository: String,
    pub(super) release_id: u64,
    pub(super) asset_name: String,
    pub(super) include_prereleases: bool,
}

pub(super) fn root(
    bound: &BoundRead,
    destination: &Path,
    choice: Choice,
    limit: DownloadLimit,
) -> Result<(PathBuf, ManagedSource), String> {
    let release = bound
        .package_release(&choice.repository, choice.release_id)
        .map_err(safe)?;
    let bytes = bound
        .download_release(
            &choice.repository,
            choice.release_id,
            &choice.asset_name,
            choice.include_prereleases,
        )
        .map_err(safe)?;
    archive::extract_with_limit(&bytes, destination, limit)?;
    let root = stage::package_root(destination)?;
    let content = files::fingerprint(&root)?;
    let metadata = ManagedSource::Release {
        repository: choice.repository,
        release_id: release.id,
        tag: release.tag_name,
        asset_name: choice.asset_name,
        include_prereleases: choice.include_prereleases,
        content,
    };
    Ok((root, metadata))
}
