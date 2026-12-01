//! Unsigned drafts, for developer mode: one nsh project per folder under
//! `tsx/drafts/`, which is owner-only. A draft never runs from anywhere
//! else: its name is checked, every file path is checked, and a symlink
//! anywhere in it is refused. A draft has an app ID of its own,
//! `draft.<name>`, the release key `unsigned` and an install of its own, so
//! it never reaches a signed package's storage or grants.

mod files;
mod locks;
mod names;
#[cfg(test)]
#[cfg(unix)]
mod ownership_tests;
mod template;
#[cfg(test)]
#[cfg(unix)]
mod tests;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest as _, Sha256};

pub(crate) use files::{Entry, FILE_MAX, list as list_files, owner_folder, read as read_file};
pub(crate) use locks::DraftLock;
pub(crate) use names::{Name, RelPath};
pub(crate) use template::{Template, package_sources};

use crate::grant::Identity;
use crate::guard;
use crate::store::{self, Paths};

/// The app ID prefix of every draft. A signed package never runs under it.
pub(crate) const APP_ID_PREFIX: &str = "draft.";
/// The release key of every draft.
pub(crate) const KEY_ID: &str = "unsigned";
/// A draft's nsh manifest.
pub(crate) const MANIFEST: &str = "nsh.json";
/// The record of each draft's install, beside the drafts.
const INSTALLS: &str = ".installs.json";
/// The number of hexadecimal characters in an install identity.
const INSTALL_ID_LEN: usize = 16;
/// The most drafts one person keeps.
const DRAFTS_MAX: usize = 50;
/// The longest name a draft takes from its title, in characters.
const SLUG_MAX: usize = 30;

/// The drafts folder.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Drafts {
    root: PathBuf,
    paths: Paths,
}

/// One draft, as its manifest describes it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Draft {
    pub(crate) name: Name,
    /// The panel's name from `nsh.json`, or the folder name.
    pub(crate) title: String,
    /// The same `nsh.json` bytes that supplied the title and declarations.
    pub(crate) manifest_revision: Option<String>,
    pub(crate) identity: Identity,
    pub(crate) dir: PathBuf,
    paths: Paths,
}

#[derive(Debug)]
pub(crate) enum RevisionError {
    Conflict,
    Missing,
    Failed(String),
}

/// Where a new draft starts from.
pub(crate) enum Origin {
    Template(Template),
    /// A signed package: its name, source map and declared host names.
    Package {
        name: String,
        source_map: String,
        host: Vec<String>,
    },
}

impl Drafts {
    pub(crate) fn of(paths: &Paths) -> Self {
        Self {
            root: paths.drafts(),
            paths: paths.clone(),
        }
    }

    /// Creates the drafts folder owner-only, with the folders above it.
    fn ensure(&self) -> Result<(), String> {
        if let Some(parent) = self.root.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        files::owner_folder(&self.root)
    }

    /// Locks one name independently of the draft directory, which Delete
    /// removes and Create may replace.
    pub(crate) fn lock_name(&self, name: &Name) -> Result<DraftLock, String> {
        self.ensure()?;
        locks::name(&self.root, name)
    }

    fn lock_installs(&self) -> Result<DraftLock, String> {
        locks::installs(&self.root)
    }

    /// Every draft, by name. A folder that is not a draft is left out.
    pub(crate) fn list(&self) -> Vec<Draft> {
        let Ok(installs) = self.read_installs() else {
            return Vec::new();
        };
        let mut drafts: Vec<Draft> = fs::read_dir(&self.root)
            .map(|entries| {
                entries
                    .flatten()
                    .filter_map(|entry| Name::parse(&entry.file_name().to_string_lossy()).ok())
                    .filter_map(|name| self.open_with(&name, &installs).ok())
                    .collect()
            })
            .unwrap_or_default();
        drafts.sort_by(|a, b| a.name.cmp(&b.name));
        drafts
    }

    /// The draft `name`, if its folder is a real folder in the drafts folder.
    pub(crate) fn open(&self, name: &Name) -> Result<Draft, String> {
        self.open_with(name, &self.read_installs()?)
    }

    fn open_with(&self, name: &Name, installs: &BTreeMap<String, String>) -> Result<Draft, String> {
        let dir = self.dir(name)?;
        let (manifest, manifest_revision) = read_manifest(&dir);
        let install = installs
            .get(name.as_str())
            .filter(|install| valid_install(install))
            .cloned()
            .ok_or_else(|| format!("The install identity for draft {name} is missing."))?;
        Ok(Draft {
            title: manifest_title(&manifest).unwrap_or_else(|| name.to_string()),
            manifest_revision,
            identity: Identity {
                app_id: app_id(name),
                key_id: KEY_ID.into(),
                install,
                declared: Identity::declared_tiers(&manifest_host(&manifest)),
            },
            name: name.clone(),
            dir,
            paths: self.paths.clone(),
        })
    }

    /// The folder of the draft `name`: a plain folder, never a symlink.
    fn dir(&self, name: &Name) -> Result<PathBuf, String> {
        let dir = self.root.join(name.as_str());
        let meta = fs::symlink_metadata(&dir).map_err(|_| format!("There is no draft {name}."))?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(format!("The draft {name} is not a plain folder."));
        }
        Ok(dir)
    }

    /// Creates the draft `name` from `origin`.
    pub(crate) fn create(&self, name: &Name, origin: Origin) -> Result<Draft, String> {
        self.create_guarded(name, origin, || Ok(()))
    }

    pub(crate) fn create_guarded(
        &self,
        name: &Name,
        origin: Origin,
        check: impl FnOnce() -> Result<(), String>,
    ) -> Result<Draft, String> {
        let _name_lock = self.lock_name(name)?;
        store::locked(|| self.create_locked(name, origin, check))
    }

    fn create_locked(
        &self,
        name: &Name,
        origin: Origin,
        check: impl FnOnce() -> Result<(), String>,
    ) -> Result<Draft, String> {
        let _installs_lock = self.lock_installs()?;
        if self.list().len() >= DRAFTS_MAX {
            return Err(format!(
                "Keep at most {DRAFTS_MAX} drafts; delete one first."
            ));
        }
        let start = match origin {
            Origin::Template(template) => template.start(),
            Origin::Package {
                name: title,
                source_map,
                host,
            } => template::from_package(&title, &source_map, host)?,
        };
        let mut installs = self.read_installs()?;
        check()?;
        let dir = self.root.join(name.as_str());
        files::create_owner_folder(&dir).map_err(|error| match fs::symlink_metadata(&dir) {
            Ok(_) => format!("A draft named {name} already exists."),
            Err(_) => error,
        })?;
        let app_id = app_id(name);
        let manifest = template::manifest(&app_id, &start);
        // Every file, a fork's included, goes through the same checks as an
        // edit.
        let written = std::iter::once((RelPath::parse(MANIFEST)?, manifest))
            .chain(start.files)
            .try_for_each(|(path, text)| write_checked(&dir, &app_id, &path, &text));
        if let Err(error) = written {
            let _ = fs::remove_dir_all(&dir);
            return Err(error);
        }
        installs.insert(name.to_string(), store::new_install_id());
        if let Err(error) = self.write_installs(&installs) {
            let _ = fs::remove_dir_all(&dir);
            return Err(error);
        }
        self.open(name)
    }

    /// A free name for a new draft, from `base`: `base`, then `base-2`, ...
    pub(crate) fn free_name(&self, base: &str) -> Result<Name, String> {
        let base = slug(base);
        (1..=DRAFTS_MAX + 1)
            .map(|n| {
                if n == 1 {
                    base.clone()
                } else {
                    format!("{base}-{n}")
                }
            })
            .find(|candidate| !self.root.join(candidate).exists())
            .ok_or_else(|| "No free draft name.".to_owned())
            .and_then(|candidate| Name::parse(&candidate))
    }

    /// Deletes the draft `name`, its files, build output and saved data,
    /// and its install, so a new draft of that name asks again.
    pub(crate) fn delete(&self, paths: &Paths, draft: &Draft) -> Result<(), String> {
        let _name_lock = self.lock_name(&draft.name)?;
        store::locked(|| {
            let _installs_lock = self.lock_installs()?;
            if !valid_install(&draft.identity.install) {
                return Err("This draft has no registered install identity.".into());
            }
            let mut installs = self.read_installs()?;
            let current = self.open_with(&draft.name, &installs)?;
            if current.identity.install != draft.identity.install || current.dir != draft.dir {
                return Err("This draft has been replaced; refresh before deleting it.".into());
            }
            let data = paths.draft_data(&app_id(&draft.name), KEY_ID, &draft.identity.install);
            let dir = self.dir(&draft.name)?;
            installs.remove(draft.name.as_str());
            self.write_installs(&installs)?;
            let delete_result = (|| {
                if data.exists() {
                    fs::remove_dir_all(data).map_err(|error| error.to_string())?;
                }
                fs::remove_dir_all(&dir).map_err(|error| error.to_string())
            })();
            if let Err(error) = delete_result {
                let previous = self.read_installs().and_then(|mut current| {
                    current.insert(draft.name.to_string(), draft.identity.install.clone());
                    self.write_installs(&current)
                });
                return Err(previous.err().map_or(error.clone(), |restore| {
                    format!("{error}; could not restore the install index: {restore}")
                }));
            }
            Ok(())
        })
    }

    fn read_installs(&self) -> Result<BTreeMap<String, String>, String> {
        let path = self.root.join(INSTALLS);
        match fs::read_to_string(path) {
            Ok(text) => {
                let installs: BTreeMap<String, String> =
                    serde_json::from_str(&text).map_err(install_index_read_error)?;
                if installs
                    .iter()
                    .any(|(name, install)| Name::parse(name).is_err() || !valid_install(install))
                {
                    return Err("The draft install identity index is invalid.".into());
                }
                Ok(installs)
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let entries = match fs::read_dir(&self.root) {
                    Ok(entries) => entries,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Ok(BTreeMap::new());
                    }
                    Err(error) => {
                        return Err(install_index_read_error(error));
                    }
                };
                if entries.flatten().any(|entry| {
                    Name::parse(&entry.file_name().to_string_lossy()).is_ok()
                        && entry.file_type().is_ok_and(|kind| kind.is_dir())
                }) {
                    return Err("The draft install identity index is missing.".into());
                }
                Ok(BTreeMap::new())
            }
            Err(error) => Err(install_index_read_error(error)),
        }
    }

    fn write_installs(&self, installs: &BTreeMap<String, String>) -> Result<(), String> {
        let text = serde_json::to_string_pretty(installs).map_err(|error| error.to_string())?;
        store::replace(&self.root.join(INSTALLS), text.as_bytes())
    }
}

impl Draft {
    /// Locks this draft's stable per-name path. Call `require_current` before
    /// modifying output while the returned file is held.
    pub(crate) fn lock_name(&self) -> Result<DraftLock, String> {
        let Some(root) = self.dir.parent() else {
            return Err("The draft has no drafts folder.".into());
        };
        locks::name(root, &self.name)
    }

    pub(crate) fn try_lock_name(&self) -> Result<Option<DraftLock>, String> {
        let Some(root) = self.dir.parent() else {
            return Err("The draft has no drafts folder.".into());
        };
        locks::try_name(root, &self.name)
    }

    /// Checks the immutable install ID after acquiring this draft's name lock.
    pub(crate) fn require_current(&self) -> Result<(), String> {
        let Some(root) = self.dir.parent() else {
            return Err("The draft has no drafts folder.".into());
        };
        let current = Drafts {
            root: root.to_path_buf(),
            paths: self.paths.clone(),
        }
        .open(&self.name)?;
        if current.identity.install == self.identity.install && current.dir == self.dir {
            Ok(())
        } else {
            Err("This draft has been replaced; refresh and try again.".into())
        }
    }

    /// The draft's files, checked for symlinks.
    pub(crate) fn files(&self) -> Result<Vec<Entry>, String> {
        files::list(&self.dir)
    }

    pub(crate) fn read(&self, path: &RelPath) -> Result<String, String> {
        files::read(&self.dir, path)
    }

    pub(crate) fn read_current(&self, path: &RelPath) -> Result<String, String> {
        let _name_lock = self.try_current_lock()?;
        self.read(path)
    }

    #[cfg(test)]
    pub(crate) fn write(&self, path: &RelPath, text: &str) -> Result<(), String> {
        self.write_guarded(path, text, || Ok(()))
    }

    /// Writes a file after admission is rechecked under the edit locks.
    /// `nsh.json` is rebuilt from its allowed keys with the draft's own app ID.
    pub(crate) fn write_guarded(
        &self,
        path: &RelPath,
        text: &str,
        check: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let _name_lock = self.try_current_lock()?;
        store::locked(|| {
            check()?;
            write_checked(&self.dir, &self.identity.app_id, path, text)
        })
    }

    /// Writes `text` only if `path` still contains the revision the editor
    /// opened. The comparison and write share the lock used by other draft
    /// edits, so an approved write cannot be overwritten between them.
    pub(crate) fn write_if_unchanged(
        &self,
        path: &RelPath,
        revision: &str,
        text: &str,
    ) -> Result<String, RevisionError> {
        let _name_lock = self.try_current_lock().map_err(RevisionError::Failed)?;
        store::locked(|| {
            let current = self.read(path).map_err(|error| {
                if files::is_missing_error(path, &error) {
                    RevisionError::Missing
                } else {
                    RevisionError::Failed(error)
                }
            })?;
            if current != revision {
                return Err(RevisionError::Conflict);
            }
            write_checked(&self.dir, &self.identity.app_id, path, text)
                .map_err(RevisionError::Failed)?;
            self.read(path).map_err(RevisionError::Failed)
        })
    }

    /// Recreates a file only if it is still missing, after explicit user
    /// confirmation. A concurrent replacement is never overwritten.
    pub(crate) fn write_if_missing(
        &self,
        path: &RelPath,
        text: &str,
    ) -> Result<String, RevisionError> {
        let _name_lock = self.try_current_lock().map_err(RevisionError::Failed)?;
        store::locked(|| {
            match self.read(path) {
                Ok(_) => return Err(RevisionError::Conflict),
                Err(error) if files::is_missing_error(path, &error) => {}
                Err(error) => return Err(RevisionError::Failed(error)),
            }
            write_checked(&self.dir, &self.identity.app_id, path, text)
                .map_err(RevisionError::Failed)?;
            self.read(path).map_err(RevisionError::Failed)
        })
    }

    #[cfg(test)]
    pub(crate) fn delete_file(&self, path: &RelPath) -> Result<(), String> {
        self.delete_file_guarded(path, || Ok(()))
    }

    pub(crate) fn delete_file_guarded(
        &self,
        path: &RelPath,
        check: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        if path.is(MANIFEST) {
            return Err("A draft keeps its nsh.json; edit it instead.".into());
        }
        let _name_lock = self.try_current_lock()?;
        store::locked(|| {
            check()?;
            files::delete(&self.dir, path)
        })
    }

    fn try_current_lock(&self) -> Result<DraftLock, String> {
        let lock = self
            .try_lock_name()?
            .ok_or_else(|| "The draft is busy; try again shortly.".to_owned())?;
        self.require_current()?;
        Ok(lock)
    }

    /// nsh's build and log folder, which agents and the editor never write.
    pub(crate) fn output_dir(&self) -> PathBuf {
        self.dir.join(".nsh")
    }

    pub(crate) fn state_dir(&self) -> Result<PathBuf, String> {
        if !valid_install(&self.identity.install) {
            return Err("The draft has no valid install identity.".into());
        }
        Ok(self
            .paths
            .draft_data(
                &self.identity.app_id,
                &self.identity.key_id,
                &self.identity.install,
            )
            .join("app-state"))
    }
}

fn valid_install(install: &str) -> bool {
    install.len() == INSTALL_ID_LEN && install.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn install_index_read_error(error: impl std::fmt::Display) -> String {
    format!("Could not read draft install identities: {error}")
}

/// The app ID of the draft `name`.
pub(crate) fn app_id(name: &Name) -> String {
    format!("{APP_ID_PREFIX}{name}")
}

/// Writes `path` in the draft folder `dir` of `app_id`, through the draft
/// guard.
fn write_checked(dir: &Path, app_id: &str, path: &RelPath, text: &str) -> Result<(), String> {
    guard::check_path(path)?;
    if path.is(MANIFEST) {
        let manifest_path = RelPath::parse(MANIFEST)?;
        return files::write(dir, &manifest_path, &guard::manifest(text, app_id)?);
    }
    files::write(dir, path, text)
}

fn read_manifest(dir: &Path) -> (Value, Option<String>) {
    let Ok(text) = RelPath::parse(MANIFEST).and_then(|path| files::read(dir, &path)) else {
        return (Value::Null, None);
    };
    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
    (value, Some(manifest_revision(&text)))
}

pub(crate) fn manifest_revision(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn manifest_title(manifest: &Value) -> Option<String> {
    manifest["name"]
        .as_str()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
}

/// The host capability names a manifest declares.
fn manifest_host(manifest: &Value) -> Vec<String> {
    manifest["capabilities"]["host"]
        .as_array()
        .map(|names| {
            names
                .iter()
                .filter_map(|name| name.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

/// `text` as a draft name: lower case, other characters as dashes.
fn slug(text: &str) -> String {
    let mut slug: String = text
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    if !slug.starts_with(|c: char| c.is_ascii_lowercase()) {
        slug.insert_str(0, "panel-");
    }
    slug.truncate(SLUG_MAX);
    slug.trim_end_matches('-').to_owned()
}
