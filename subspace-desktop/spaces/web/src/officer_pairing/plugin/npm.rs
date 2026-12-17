//! Leave registrations in place. Only OpenCode resolves and installs npm packages.
use super::{Action, DIRECTORY, ENTRY, PACKAGE, Plugin};
use rustix::fs::{CWD, RenameFlags, renameat_with};
use sha2::{Digest, Sha256};
use std::{fs, io, path::Path};

const LATEST: &str = "@aiconsultancy/subspace-fleet@latest";
const CONFIG: [&str; 5] = [
    "opencode.json",
    "opencode.jsonc",
    "config.json",
    "tui.json",
    "tui.jsonc",
];

// Identify the broken GUI by its contents. Desktop and npm releases can ship at different times.
const BROKEN_GUI: &str = "af943340d46a4803496862a98e5bd69c0b7ef8cd8b244077bba0180e9f5d5bce";

pub(super) fn registration(plugin: &Plugin) -> Option<Action> {
    inspect(plugin, BROKEN_GUI)
}

fn inspect(plugin: &Plugin, digest: &str) -> Option<Action> {
    let mut latest = false;
    for name in CONFIG {
        let path = plugin.config.join(name);
        let text = match read(&path) {
            Ok(text) => text,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return Some(Action::External),
        };
        let Some(count) = mentions(&text) else {
            return Some(Action::External);
        };
        if count == 0 {
            continue;
        }
        if latest || count != 1 || name != CONFIG[0] || !automatic(&text) {
            return Some(Action::External);
        }
        latest = true;
    }
    if !latest {
        return None;
    }
    Some(if stale(plugin, digest).is_ok() {
        Action::Refresh
    } else {
        Action::External
    })
}

fn read(path: &Path) -> io::Result<String> {
    String::from_utf8(super::read_file(path)?).map_err(io::Error::other)
}

// Decode JSON string tokens, skipping JSONC comments. This also covers
// tuples, escaped paths and duplicate keys without rewriting the document.
fn mentions(mut text: &str) -> Option<usize> {
    let mut count = 0;
    while let Some(i) = text.find(['/', '"']) {
        text = &text[i..];
        if text.starts_with("//") {
            text = text.split_once(['\r', '\n']).map_or("", |(_, rest)| rest);
        } else if let Some(comment) = text.strip_prefix("/*") {
            text = comment.split_once("*/")?.1;
        } else {
            let mut strings = serde_json::Deserializer::from_str(text).into_iter::<String>();
            let value = strings.next()?.ok()?;
            if [PACKAGE, DIRECTORY, "opencode-fleet-pairing"]
                .iter()
                .any(|name| value.contains(name))
            {
                count += 1;
            }
            text = &text[strings.byte_offset()..];
        }
    }
    Some(count)
}

fn automatic(text: &str) -> bool {
    #[derive(serde::Deserialize)]
    struct Config {
        plugins: Vec<serde_json::Value>,
    }
    serde_json::from_str::<Config>(text).is_ok_and(|c| c.plugins.iter().any(|v| v == LATEST))
}

fn generation(plugin: &Plugin) -> io::Result<std::path::PathBuf> {
    let custom = || io::Error::other("Unrecognised OpenCode cache");
    let mut path = plugin.cache.clone();
    if !fs::symlink_metadata(&path)?.is_dir() {
        return Err(custom());
    }
    for part in ["npm", "@aiconsultancy", "subspace-fleet@latest"] {
        path.push(part);
        if !fs::symlink_metadata(&path)?.is_dir() {
            return Err(custom());
        }
    }
    let mut dirs = fs::read_dir(&path)?;
    let dir = dirs.next().ok_or_else(custom)??;
    if dirs.next().is_some()
        || !dir.file_type()?.is_dir()
        || !dir
            .file_name()
            .as_encoded_bytes()
            .iter()
            .all(u8::is_ascii_digit)
    {
        return Err(custom());
    }
    Ok(dir.path())
}

fn stale(plugin: &Plugin, digest: &str) -> io::Result<()> {
    let custom = || io::Error::other("Unrecognised OpenCode cache");
    if !matches!(fs::symlink_metadata(plugin.destination()), Err(e) if e.kind() == io::ErrorKind::NotFound)
    {
        return Err(custom());
    }
    let mut path = generation(plugin)?;
    let root: serde_json::Value = serde_json::from_str(&read(&path.join("package.json"))?)?;
    if root != serde_json::json!({"dependencies": { (PACKAGE): "0.17.0" }}) {
        return Err(custom());
    }
    for part in ["node_modules", "@aiconsultancy", "subspace-fleet"] {
        path.push(part);
        if !fs::symlink_metadata(&path)?.is_dir() {
            return Err(custom());
        }
    }
    let manifest: serde_json::Value = serde_json::from_str(&read(&path.join("package.json"))?)?;
    if manifest["name"] != PACKAGE
        || manifest["version"] != "0.17.0"
        || !fs::symlink_metadata(path.join("dist"))?.is_dir()
        || hex::encode(Sha256::digest(read(&path.join(ENTRY))?)) != digest
    {
        return Err(custom());
    }
    Ok(())
}

pub(super) fn refresh(plugin: &Plugin) -> io::Result<()> {
    quarantine(plugin, BROKEN_GUI)
}

fn quarantine(plugin: &Plugin, digest: &str) -> io::Result<()> {
    let backup = tempfile::Builder::new()
        .prefix(".subspace-npm-")
        .tempdir_in(&plugin.cache)?;
    if inspect(plugin, digest) != Some(Action::Refresh) {
        return Err(io::Error::other("Plugin registration changed"));
    }
    renameat_with(
        CWD,
        plugin.cache.join("npm").join(LATEST),
        CWD,
        backup.keep().join("subspace-fleet@latest"),
        RenameFlags::NOREPLACE,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn only_a_single_unchanged_automatic_cache_can_move() {
        let (_root, plugin) = super::super::tests::fixture();
        fs::create_dir_all(&plugin.config).unwrap();
        let config = plugin.config.join("opencode.json");
        let text = r#"{"plugins":["other","@aiconsultancy/subspace-fleet@latest"]}"#;
        fs::write(&config, text).unwrap();
        let cache = plugin.cache.join("npm").join(LATEST);
        let dir = cache.join("123");
        let package = dir.join("node_modules").join(PACKAGE);
        fs::create_dir_all(package.join("dist")).unwrap();
        fs::write(
            dir.join("package.json"),
            r#"{"dependencies":{"@aiconsultancy/subspace-fleet":"0.17.0"}}"#,
        )
        .unwrap();
        fs::write(
            package.join("package.json"),
            r#"{"name":"@aiconsultancy/subspace-fleet","version":"0.17.0"}"#,
        )
        .unwrap();
        fs::write(package.join(ENTRY), "fixture").unwrap();
        let digest = hex::encode(Sha256::digest("fixture"));
        assert_eq!(registration(&plugin), Some(Action::External));
        assert_eq!(inspect(&plugin, &digest), Some(Action::Refresh));
        for other in [
            text.replace("latest", "0.17.0"),
            text.replace("other", LATEST),
        ] {
            fs::write(&config, other).unwrap();
            assert!(quarantine(&plugin, &digest).is_err());
        }
        fs::write(&config, text).unwrap();
        symlink(&dir, cache.join("456")).unwrap();
        assert!(quarantine(&plugin, &digest).is_err());
        fs::remove_file(cache.join("456")).unwrap();
        let sibling = plugin.cache.join("npm/other");
        fs::write(&sibling, "unchanged").unwrap();
        quarantine(&plugin, &digest).unwrap();
        assert!(!cache.exists());
        assert_eq!(fs::read_to_string(config).unwrap(), text);
        assert_eq!(fs::read_to_string(sibling).unwrap(), "unchanged");
        assert!(!plugin.destination().exists());
    }
}
