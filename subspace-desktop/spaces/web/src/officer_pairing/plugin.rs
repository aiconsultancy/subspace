//! Install only the GUI payload from the app bundle, without running a package manager.
use std::{
    env, fs, io,
    path::{Path, PathBuf},
};

use sha2::{Digest, Sha256};

const DIRECTORY: &str = "subspace-fleet-opencode-pairing";
const PACKAGE: &str = "@aiconsultancy/subspace-fleet";
const ENTRY: &str = "dist/gui-experimental.cjs";
const RECEIPT: &str = ".subspace-sha256";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Action {
    Install,
    Update,
    External,
}

impl Action {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Install => "Install OpenCode plugin",
            Self::Update => "Update OpenCode plugin",
            Self::External => "Check plugin in OpenCode settings",
        }
    }
}

struct Plugin {
    bundle: PathBuf,
    config: PathBuf,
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
            custom_config,
        })
    }

    fn destination(&self) -> PathBuf {
        self.config.join("plugins").join(DIRECTORY)
    }

    fn action(&self) -> io::Result<Option<Action>> {
        let bundled = Payload::read(&self.bundle)?;
        if self.custom_config {
            return Ok(Some(Action::External));
        }
        for name in [
            "opencode.json",
            "opencode.jsonc",
            "config.json",
            "tui.json",
            "tui.jsonc",
        ] {
            match fs::read_to_string(self.config.join(name)) {
                Ok(text)
                    if text.contains(PACKAGE)
                        || text.contains("opencode-fleet-pairing")
                        || text.contains(DIRECTORY) =>
                {
                    return Ok(Some(Action::External));
                }
                Err(err) if err.kind() != io::ErrorKind::NotFound => {
                    return Ok(Some(Action::External));
                }
                _ => {}
            }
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
        let dest = self.destination();
        let plugins = self.config.join("plugins");
        fs::create_dir_all(&plugins)?;
        if !fs::symlink_metadata(&plugins)?.is_dir() {
            return Err(io::Error::other("Custom plugin directory"));
        }
        let stage = tempfile::tempdir_in(&self.config)?;
        Payload::read(&self.bundle)?.write(stage.path())?;
        if expected == Action::Install {
            return fs::rename(stage.path(), dest);
        }
        // Keep the original outside plugin discovery until the replacement succeeds.
        let backup = tempfile::tempdir_in(&self.config)?;
        let old = backup.path().join(DIRECTORY);
        fs::rename(&dest, &old)?;
        // The folder may have changed since inspection. Never discard unknown files.
        let replace = || {
            let previous = Payload::read(&old)?;
            if !previous.managed(&old) || previous.version >= Payload::read(stage.path())?.version {
                return Err(io::Error::other("Plugin installation changed"));
            }
            fs::rename(stage.path(), &dest)
        };
        if let Err(error) = replace() {
            if fs::rename(&old, &dest).is_err() {
                let _ = backup.keep();
            }
            return Err(error);
        }
        Ok(())
    }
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
            || !fs::symlink_metadata(path.join(ENTRY))?.is_file()
            || !fs::symlink_metadata(path.join("package.json"))?.is_file()
        {
            return Err(io::Error::other("Expected a regular plugin installation"));
        }
        let manifest = fs::read(path.join("package.json"))?;
        let json: serde_json::Value = serde_json::from_slice(&manifest)?;
        let version = json["version"].as_str().and_then(version);
        let script = fs::read(path.join(ENTRY))?;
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
        let stamped = fs::symlink_metadata(&file).is_ok_and(|m| m.is_file())
            && fs::read_to_string(file).is_ok_and(|s| s == receipt);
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
    fs::read_dir(path).is_ok_and(|entries| entries.count() == count)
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

    fn fixture() -> (tempfile::TempDir, Plugin) {
        let root = tempfile::tempdir().unwrap();
        let plugin = Plugin {
            bundle: root.path().join("app"),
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
