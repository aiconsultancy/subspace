//! Exact check of the materialised folder against the validated tree.

use std::path::Path;

use subspace_core::http::Error;

use super::Contents;
use crate::validate;

const MATERIALIZED_MISMATCH: &str = "The selected Git folder did not materialise exactly the validated files. Select a different folder or a built release ZIP.";

/// The paths, sizes and directories must match the validated tree exactly.
/// Git may apply sparse selection case-insensitively on a case-insensitive
/// filesystem, so this rejects a case-variant sibling materialised under the
/// selected folder as well as missing, extra or resized entries.
pub(crate) fn verify_materialized(root: &Path, contents: &Contents) -> Result<(), Error> {
    let mut seen = 0_usize;
    walk(root, "", contents, &mut seen)?;
    complete(seen, contents.files.len())
}

fn complete(seen: usize, expected: usize) -> Result<(), Error> {
    if seen != expected {
        return Err(validate::invalid(MATERIALIZED_MISMATCH));
    }
    Ok(())
}

fn walk(
    directory: &Path,
    prefix: &str,
    contents: &Contents,
    seen: &mut usize,
) -> Result<(), Error> {
    for entry in entries(directory)? {
        visit(entry, prefix, contents, seen)?;
    }
    Ok(())
}

fn entries(directory: &Path) -> Result<std::fs::ReadDir, Error> {
    let metadata = std::fs::symlink_metadata(directory)
        .map_err(|_| validate::invalid(MATERIALIZED_MISMATCH))?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(validate::invalid(MATERIALIZED_MISMATCH));
    }
    std::fs::read_dir(directory).map_err(|_| validate::invalid(MATERIALIZED_MISMATCH))
}

fn visit(
    entry: std::io::Result<std::fs::DirEntry>,
    prefix: &str,
    contents: &Contents,
    seen: &mut usize,
) -> Result<(), Error> {
    let entry = entry.map_err(|_| validate::invalid(MATERIALIZED_MISMATCH))?;
    let relative = relative(prefix, &entry)?;
    visit_entry(entry, &relative, contents, seen)
}

fn relative(prefix: &str, entry: &std::fs::DirEntry) -> Result<String, Error> {
    let name = entry
        .file_name()
        .to_str()
        .ok_or_else(|| validate::invalid(MATERIALIZED_MISMATCH))?
        .to_owned();
    Ok(if prefix.is_empty() {
        name
    } else {
        format!("{prefix}/{name}")
    })
}

fn visit_entry(
    entry: std::fs::DirEntry,
    relative: &str,
    contents: &Contents,
    seen: &mut usize,
) -> Result<(), Error> {
    let file_type = entry
        .file_type()
        .map_err(|_| validate::invalid(MATERIALIZED_MISMATCH))?;
    if file_type.is_symlink() {
        return Err(validate::invalid(MATERIALIZED_MISMATCH));
    }
    if file_type.is_dir() {
        return visit_directory(&entry, relative, contents, seen);
    }
    if file_type.is_file() {
        return visit_file(&entry, relative, contents, seen);
    }
    Err(validate::invalid(MATERIALIZED_MISMATCH))
}

fn visit_directory(
    entry: &std::fs::DirEntry,
    relative: &str,
    contents: &Contents,
    seen: &mut usize,
) -> Result<(), Error> {
    if !contents.directories.contains(relative) {
        return Err(validate::invalid(MATERIALIZED_MISMATCH));
    }
    walk(&entry.path(), relative, contents, seen)
}

fn visit_file(
    entry: &std::fs::DirEntry,
    relative: &str,
    contents: &Contents,
    seen: &mut usize,
) -> Result<(), Error> {
    let expected = contents
        .files
        .get(relative)
        .ok_or_else(|| validate::invalid(MATERIALIZED_MISMATCH))?
        .size;
    let actual = entry
        .metadata()
        .map_err(|_| validate::invalid(MATERIALIZED_MISMATCH))?
        .len();
    if actual != expected {
        return Err(validate::invalid(MATERIALIZED_MISMATCH));
    }
    *seen += 1;
    if *seen > contents.files.len() {
        return Err(validate::invalid(MATERIALIZED_MISMATCH));
    }
    Ok(())
}

#[cfg(test)]
mod tests;
