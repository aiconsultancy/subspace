use std::path::{Path, PathBuf};

use subspace_framework::client_github::{BoundRead, ResolvedRepository};

use super::{DownloadLimit, paths, safe, stage};
use crate::install::archive;

pub(super) fn repository_assets(
    bound: &BoundRead,
    resolved: &ResolvedRepository,
    relative: &Path,
    scratch: &Path,
    limit: DownloadLimit,
) -> Result<PathBuf, String> {
    let archive =
        || repository_archive(bound, resolved, scratch, limit).map(|root| root.join(relative));
    if relative.as_os_str().is_empty() {
        return archive();
    }
    let checkout = scratch.join("checkout");
    let folder = paths::text(relative)?;
    #[cfg(test)]
    if crate::install::git_test_support::missing() {
        return folder_or_archive(Ok(false), checkout.join(relative), archive);
    }
    let result = bound
        .checkout_repository_folder(&resolved.repository, &resolved.commit, &folder, &checkout)
        .map_err(safe);
    folder_or_archive(result, checkout.join(relative), archive)
}

pub(in crate::install) fn folder_or_archive(
    checkout: Result<bool, String>,
    folder: PathBuf,
    archive: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<PathBuf, String> {
    if checkout? {
        return Ok(folder);
    }
    subspace_framework::core::log::Logger::new(crate::INSTANCE).record(
        subspace_framework::core::log::Level::Info,
        "Git is not installed; using the repository ZIP download fallback.",
        &[],
    );
    archive()
        .map_err(|error| format!("Git is not installed; repository ZIP fallback failed. {error}"))
}

fn repository_archive(
    bound: &BoundRead,
    resolved: &ResolvedRepository,
    scratch: &Path,
    limit: DownloadLimit,
) -> Result<PathBuf, String> {
    let bytes = bound
        .download_repository(&resolved.repository, &resolved.commit)
        .map_err(safe)?;
    let destination = scratch.join("archive");
    std::fs::create_dir(&destination).map_err(|_| "Cannot stage repository archive.")?;
    archive::extract_with_limit(&bytes, &destination, limit)?;
    stage::package_root(&destination)
}
