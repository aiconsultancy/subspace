//! Install only the GUI payload from the app bundle, without running a package manager.
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

use rustix::fs::{CWD, RenameFlags, renameat_with};
use sha2::{Digest, Sha256};

mod npm;

const DIRECTORY: &str = "subspace-fleet-opencode-pairing";
const PACKAGE: &str = "@aiconsultancy/subspace-fleet";
const ENTRY: &str = "dist/gui-experimental.cjs";
const RECEIPT: &str = ".subspace-sha256";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Action {
    Install,
    Update,
    Refresh,
    External,
}

impl Action {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Install => "Install OpenCode plugin",
            Self::Update | Self::Refresh => "Update OpenCode plugin",
            Self::External => "Check plugin in OpenCode settings",
        }
    }
}

struct Plugin {
    bundle: PathBuf,
    config: PathBuf,
    cache: PathBuf,
    custom_config: bool,
}

impl Plugin {
    fn locate() -> Option<Self> {
        let exe = env::current_exe().ok()?;
        let bundle = exe.parent()?.parent()?.join("Resources").join(DIRECTORY);
        let config = env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| env::home_dir().map(|home| home.join(".config")))?
            .join("opencode");
        let cache = env::var_os("XDG_CACHE_HOME")
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .or_else(|| env::home_dir().map(|home| home.join(".cache")))?
            .join("opencode");
        let custom_config = [
            "OPENCODE_CONFIG",
            "OPENCODE_CONFIG_DIR",
            "OPENCODE_CONFIG_CONTENT",
        ]
        .iter()
        .any(|key| env::var_os(key).is_some_and(|value| !value.is_empty()));
        Some(Self {
            bundle,
            config,
            cache,
            custom_config,
        })
    }

    fn destination(&self) -> PathBuf {
        self.config.join("plugins").join(DIRECTORY)
    }

    fn action(&self) -> io::Result<Option<Action>> {
        let bundled = Payload::read(&self.bundle)?;
        if self.custom_config
            || !ordinary_directory(&self.config)?
            || !ordinary_directory(&self.config.join("plugins"))?
        {
            return Ok(Some(Action::External));
        }
        if let Some(action) = npm::registration(self) {
            return Ok(Some(action));
        }
        let dest = self.destination();
        match fs::symlink_metadata(&dest) {
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Some(Action::Install)),
            Ok(meta) if meta.is_dir() => {}
            _ => return Ok(Some(Action::External)),
        }
        let Ok(current) = Payload::read(&dest) else {
            return Ok(Some(Action::External));
        };
        if !current.managed(&dest) {
            return Ok(Some(Action::External));
        }
        Ok((current.version < bundled.version).then_some(Action::Update))
    }

    fn install(&self, expected: Action) -> io::Result<()> {
        if expected == Action::External || self.action()? != Some(expected) {
            return Err(io::Error::other("Plugin installation changed"));
        }
        if expected == Action::Refresh {
            return npm::refresh(self);
        }
        let dest = self.destination();
        let plugins = self.config.join("plugins");
        fs::create_dir_all(&plugins)?;
        if !fs::symlink_metadata(&plugins)?.is_dir() {
            return Err(io::Error::other("Custom plugin directory"));
        }
        let stage = tempfile::Builder::new()
            .prefix(".subspace-plugin-")
            .tempdir_in(&self.config)?;
        Payload::read(&self.bundle)?.write(stage.path())?;
        if self.action()? != Some(expected) {
            return Err(io::Error::other("Plugin installation changed"));
        }
        if expected == Action::Install {
            renameat_with(CWD, stage.path(), CWD, dest, RenameFlags::NOREPLACE)?;
        } else {
            // Disarm cleanup before the swap. Even a concurrent edit or a crash
            // leaves the entire previous tree recoverable outside discovery.
            let backup = stage.keep();
            renameat_with(CWD, backup, CWD, dest, RenameFlags::EXCHANGE)?;
        }
        Ok(())
    }
}

fn ordinary_directory(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(meta.is_dir()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(err) => Err(err),
    }
}

fn read_file(path: &Path) -> io::Result<Vec<u8>> {
    const MAX_FILE_BYTES: u64 = 1024 * 1024;
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return Err(io::Error::other("Custom OpenCode file"));
    }
    fs::read(path)
}

struct Payload {
    manifest: Vec<u8>,
    script: Vec<u8>,
    version: [u32; 3],
}

impl Payload {
    fn read(path: &Path) -> io::Result<Self> {
        if !fs::symlink_metadata(path)?.is_dir()
            || !fs::symlink_metadata(path.join("dist"))?.is_dir()
        {
            return Err(io::Error::other("Expected a regular plugin installation"));
        }
        let manifest = read_file(&path.join("package.json"))?;
        let json: serde_json::Value = serde_json::from_slice(&manifest)?;
        let version = json["version"].as_str().and_then(version);
        let script = read_file(&path.join(ENTRY))?;
        if json["name"] != DIRECTORY
            || json["exports"]["./gui-experimental"] != format!("./{ENTRY}")
            || script.is_empty()
        {
            return Err(io::Error::other("Invalid plugin"));
        }
        Ok(Self {
            manifest,
            script,
            version: version.ok_or_else(|| io::Error::other("Invalid plugin version"))?,
        })
    }

    fn receipt(&self) -> String {
        format!(
            "{} {}",
            hex::encode(Sha256::digest(&self.manifest)),
            hex::encode(Sha256::digest(&self.script))
        )
    }

    fn managed(&self, path: &Path) -> bool {
        let receipt = self.receipt();
        // The original two-file development install predates receipts.
        let legacy = receipt
            == "05afb3675a63419cab695379b065c45d20dded0068dfc97c97aa3dcf6d697b43 5b1aa605ef1db12c6abe4e50d8323b19e174fc096f5353b8e33bff8d82c4eac9";
        let file = path.join(RECEIPT);
        let stamped = read_file(&file).is_ok_and(|s| s == receipt.as_bytes());
        (legacy || stamped)
            && exact_files(path, 2 + usize::from(stamped))
            && exact_files(&path.join("dist"), 1)
    }

    fn write(&self, path: &Path) -> io::Result<()> {
        fs::create_dir(path.join("dist"))?;
        fs::write(path.join("package.json"), &self.manifest)?;
        fs::write(path.join(ENTRY), &self.script)?;
        fs::write(path.join(RECEIPT), self.receipt())
    }
}

fn exact_files(path: &Path, count: usize) -> bool {
    let finder = fs::symlink_metadata(path.join(".DS_Store")).is_ok_and(|m| m.is_file());
    fs::read_dir(path)
        .is_ok_and(|entries| entries.take(count + 2).count() == count + usize::from(finder))
}

fn version(text: &str) -> Option<[u32; 3]> {
    let mut parts = text.split('.');
    let values = [
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ];
    parts.next().is_none().then_some(values)
}

pub(super) fn action() -> Option<Action> {
    Plugin::locate()?.action().ok().flatten()
}

pub(super) fn install(expected: Action) -> bool {
    Plugin::locate().is_some_and(|plugin| plugin.install(expected).is_ok())
}

#[cfg(test)]
mod tests {
    use super::{Action, DIRECTORY, ENTRY, Payload, Plugin};
    use std::{fs, os::unix::fs::symlink};

    pub(super) fn fixture() -> (tempfile::TempDir, Plugin) {
        let root = tempfile::tempdir().unwrap();
        let plugin = Plugin {
            bundle: root.path().join("app"),
            cache: root.path().join("cache"),
            config: root.path().join("config"),
            custom_config: false,
        };
        write_bundle(&plugin, "0.9.0");
        (root, plugin)
    }

    fn write_bundle(plugin: &Plugin, version: &str) {
        let payload = Payload {
            manifest: serde_json::to_vec(&serde_json::json!({
                "name": DIRECTORY, "version": version,
                "exports": {"./gui-experimental": format!("./{ENTRY}")}
            }))
            .unwrap(),
            script: version.as_bytes().to_vec(),
            version: super::version(version).unwrap(),
        };
        fs::create_dir_all(&plugin.bundle).unwrap();
        if plugin.bundle.join("dist").exists() {
            fs::remove_dir_all(plugin.bundle.join("dist")).unwrap();
        }
        payload.write(&plugin.bundle).unwrap();
    }

    #[test]
    fn install_updates_only_older_copies_and_leaves_other_plugins_alone() {
        let (_root, plugin) = fixture();
        assert_eq!(plugin.action().unwrap(), Some(Action::Install));
        plugin.install(Action::Install).unwrap();
        let other = plugin.config.join("plugins/other.js");
        fs::write(&other, "other").unwrap();
        assert_eq!(plugin.action().unwrap(), None);
        write_bundle(&plugin, "0.10.0");
        assert_eq!(plugin.action().unwrap(), Some(Action::Update));
        plugin.install(Action::Update).unwrap();
        assert_eq!(
            fs::read_to_string(plugin.destination().join(ENTRY)).unwrap(),
            "0.10.0"
        );
        assert_eq!(fs::read_to_string(other).unwrap(), "other");
        write_bundle(&plugin, "0.9.0");
        assert_eq!(plugin.action().unwrap(), None);
    }

    #[test]
    fn never_replaces_modified_or_unrecognised_installs() {
        let (_root, plugin) = fixture();
        plugin.install(Action::Install).unwrap();
        write_bundle(&plugin, "1.0.0");
        let entry = plugin.destination().join(ENTRY);
        fs::write(&entry, "edited").unwrap();
        assert_eq!(plugin.action().unwrap(), Some(Action::External));
        assert!(plugin.install(Action::Update).is_err());
        assert_eq!(fs::read_to_string(entry).unwrap(), "edited");
    }

    #[test]
    fn preserves_local_additions_even_when_an_update_was_offered() {
        let (_root, plugin) = fixture();
        plugin.install(Action::Install).unwrap();
        write_bundle(&plugin, "1.0.0");
        assert_eq!(plugin.action().unwrap(), Some(Action::Update));
        let extra = plugin.destination().join("dist/local.js");
        fs::write(&extra, "custom").unwrap();
        assert!(plugin.install(Action::Update).is_err());
        assert_eq!(fs::read_to_string(extra).unwrap(), "custom");
    }

    #[test]
    fn leaves_custom_configuration_alone() {
        let (_root, mut plugin) = fixture();
        plugin.custom_config = true;
        assert_eq!(plugin.action().unwrap(), Some(Action::External));
        assert!(plugin.install(Action::Install).is_err());
        assert!(!plugin.config.exists());
    }

    #[test]
    fn atomic_swap_retains_the_original_with_finder_metadata() {
        let (_root, plugin) = fixture();
        plugin.install(Action::Install).unwrap();
        let dest = plugin.destination();
        fs::write(dest.join(".DS_Store"), "metadata").unwrap();
        write_bundle(&plugin, "1.0.0");
        plugin.install(Action::Update).unwrap();
        // Exactly the state left by an interruption immediately after the swap.
        assert_eq!(plugin.action().unwrap(), None);
        let backup = fs::read_dir(&plugin.config)
            .unwrap()
            .map(|e| e.unwrap().path())
            .find(|p| p.join(".DS_Store").is_file())
            .unwrap();
        assert_eq!(fs::read_to_string(backup.join(ENTRY)).unwrap(), "0.9.0");
        assert_eq!(fs::read_to_string(dest.join(ENTRY)).unwrap(), "1.0.0");
    }

    #[test]
    fn decodes_jsonc_and_rechecks_when_the_registration_changes() {
        let (_root, plugin) = fixture();
        fs::create_dir_all(&plugin.config).unwrap();
        let file = plugin.config.join("opencode.jsonc");
        fs::write(
            &file,
            r#"{/* "@aiconsultancy/subspace-fleet" */"plugins":["other",]}"#,
        )
        .unwrap();
        assert_eq!(plugin.action().unwrap(), Some(Action::Install));
        fs::write(
            &file,
            r#"{"plugins":[["@aiconsultancy\u002fsubspace-fleet@0.18.0",{}],]}"#,
        )
        .unwrap();
        assert_eq!(plugin.action().unwrap(), Some(Action::External));
        assert!(plugin.install(Action::Install).is_err());
        fs::write(&file, r#"{"plugin":["@aiconsultancy\/subspace-fleet"]}"#).unwrap();
        assert_eq!(plugin.action().unwrap(), Some(Action::External));
    }

    #[test]
    fn skips_symlinks_and_configured_packages() {
        let (_root, plugin) = fixture();
        fs::create_dir_all(plugin.config.join("plugins")).unwrap();
        let config = plugin.config.join("opencode.jsonc");
        fs::write(
            &config,
            r#"{"plugins":["@aiconsultancy/subspace-fleet@latest"]}"#,
        )
        .unwrap();
        assert_eq!(plugin.action().unwrap(), Some(Action::External));
        fs::remove_file(config).unwrap();
        symlink(&plugin.bundle, plugin.destination()).unwrap();
        assert!(plugin.install(Action::Install).is_err());
    }
}
