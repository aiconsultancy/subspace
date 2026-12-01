//! Lists visible draft files without following links.

use std::fs;
use std::path::Path;

use super::super::names::RelPath;
use super::Entry;

/// The deepest a draft's files are listed, in folders.
const LIST_DEPTH: usize = 8;

/// The draft's visible files, by path. Hidden names, such as nsh's `.nsh`
/// build folder, are left out; a symlink anywhere is an error.
pub(crate) fn list(draft: &Path) -> Result<Vec<Entry>, String> {
    let mut entries = Vec::new();
    walk(draft, &mut Vec::new(), &mut entries)?;
    entries.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(entries)
}

fn walk(folder: &Path, prefix: &mut Vec<String>, out: &mut Vec<Entry>) -> Result<(), String> {
    let read = fs::read_dir(folder).map_err(|error| format!("{}: {error}", folder.display()))?;
    for entry in read.flatten() {
        walk_entry(entry, prefix, out)?;
    }
    Ok(())
}

fn walk_entry(
    entry: fs::DirEntry,
    prefix: &mut Vec<String>,
    out: &mut Vec<Entry>,
) -> Result<(), String> {
    let name = entry.file_name().to_string_lossy().into_owned();
    if name.starts_with('.') || name == "node_modules" {
        return Ok(());
    }
    let path = entry.path();
    let meta = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    prefix.push(name);
    let result = walk_metadata(&path, &meta, prefix, out);
    prefix.pop();
    result
}

fn walk_metadata(
    path: &Path,
    meta: &fs::Metadata,
    prefix: &[String],
    out: &mut Vec<Entry>,
) -> Result<(), String> {
    if meta.file_type().is_symlink() {
        return Err(format!(
            "{} is a symlink. Drafts never follow symlinks; remove it.",
            path.display()
        ));
    }
    if meta.is_dir() {
        if prefix.len() < LIST_DEPTH {
            walk(path, &mut prefix.to_vec(), out)?;
        }
        return Ok(());
    }
    if !meta.is_file() {
        return Err(format!("{} is not a plain file or folder.", path.display()));
    }
    if multiply_linked(meta) {
        return Err(format!(
            "{} has multiple links; drafts refuse linked files.",
            path.display()
        ));
    }
    let path_text = prefix.join("/");
    let path_value = RelPath::parse(&path_text)
        .map_err(|_| format!("{} cannot be represented as a draft path.", path.display()))?;
    out.push(Entry {
        path: path_value,
        bytes: meta.len(),
    });
    Ok(())
}

#[cfg(unix)]
fn multiply_linked(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    metadata.nlink() != 1
}

#[cfg(not(unix))]
fn multiply_linked(_metadata: &fs::Metadata) -> bool {
    false
}
