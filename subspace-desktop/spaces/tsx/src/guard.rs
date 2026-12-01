//! What a draft may hold before nsh runs it. nsh builds native code for an
//! app with Rust crates (`nsh.json` `"rust"`, `"root"`), installs modules
//! (`"dependencies"`) and follows imports anywhere, so a draft is held to a
//! TS-only project:
//!
//! - `nsh.json` is rebuilt from an allow list on every write, and checked
//!   again before each run.
//! - Files that Cargo, mise or a package manager would honour are refused,
//!   ignoring case, as is any hidden name but nsh's own `.nsh` folder.
//! - Every import names nsh's own modules or a file inside the draft.
//! - A WGSL shader in a draft has no loop, so it cannot stall the GPU.
//!
//! On macOS nsh also runs in a sandbox (`toolchain`), which these checks do
//! not replace.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};

use crate::drafts::{MANIFEST, RelPath};

mod imports;
mod shaders;
pub(crate) use imports::check_imports;
pub(crate) use shaders::check_shaders;

/// The keys a draft's `nsh.json` may hold. `capabilities` holds only
/// `host`.
const MANIFEST_KEYS: [&str; 8] = [
    "name",
    "id",
    "version",
    "build",
    "minRuntime",
    "entry",
    "theme",
    "capabilities",
];

/// Source files whose imports are checked.
const SOURCE_EXTENSIONS: [&str; 8] = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"];

/// Why a draft may not hold a file named `component`, ignoring case: Cargo,
/// mise and package managers would act on it.
pub(crate) fn refused_name(component: &str) -> Option<&'static str> {
    let name = component.to_ascii_lowercase();
    let refused = name.ends_with(".rs")
        || name.starts_with("cargo.")
        || name.starts_with("rust-toolchain")
        || name == "nsh.lock"
        || name == "mise"
        || (name.starts_with("mise") && name.ends_with(".toml"))
        || name == "package.json"
        || name == "package-lock.json"
        || name == "node_modules";
    refused.then_some(
        "drafts hold TypeScript, TSX and JSON only: no Rust, Cargo, mise or package manager files",
    )
}

/// Refuses `path` if any of its components is a refused name.
pub(crate) fn check_path(path: &RelPath) -> Result<(), String> {
    match path.components().iter().find_map(|part| refused_name(part)) {
        Some(reason) => Err(format!("{path} cannot be in a draft: {reason}.")),
        None => Ok(()),
    }
}

/// `text` as a draft's `nsh.json`: only the allowed keys, with `id` set to
/// `app_id`. Anything else is refused by name, so an agent can fix it.
pub(crate) fn manifest(text: &str, app_id: &str) -> Result<String, String> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| format!("nsh.json is not valid JSON: {error}"))?;
    let Some(object) = value.as_object() else {
        return Err("nsh.json must be a JSON object.".into());
    };
    let unknown: Vec<&str> = object
        .keys()
        .map(String::as_str)
        .filter(|key| !MANIFEST_KEYS.contains(key))
        .collect();
    if !unknown.is_empty() {
        return Err(format!(
            "nsh.json in a draft may hold only {}; remove {}. A draft is a TS-only project: no Rust crates (rust, root) or modules (dependencies).",
            MANIFEST_KEYS.join(", "),
            unknown.join(", ")
        ));
    }
    let mut rebuilt = Map::new();
    for key in ["name", "version", "minRuntime"] {
        if let Some(field) = object.get(key) {
            let text = field
                .as_str()
                .ok_or_else(|| format!("nsh.json {key} must be text."))?;
            rebuilt.insert(key.into(), Value::String(text.to_owned()));
        }
    }
    rebuilt.insert("id".into(), Value::String(app_id.to_owned()));
    if let Some(build) = object.get("build") {
        let build = build
            .as_u64()
            .ok_or("nsh.json build must be a whole number.")?;
        rebuilt.insert("build".into(), Value::from(build));
    }
    for key in ["entry", "theme"] {
        if let Some(field) = object.get(key) {
            let file = field
                .as_str()
                .ok_or_else(|| format!("nsh.json {key} must be a file name."))?;
            let path = RelPath::parse(file)?;
            check_path(&path)?;
            rebuilt.insert(key.into(), Value::String(path.to_string()));
        }
    }
    rebuilt.insert(
        "capabilities".into(),
        serde_json::json!({ "host": host_names(object.get("capabilities"))? }),
    );
    let mut text =
        serde_json::to_string_pretty(&Value::Object(rebuilt)).map_err(|e| e.to_string())?;
    text.push('\n');
    Ok(text)
}

/// The host names under `capabilities`, which may hold nothing else.
fn host_names(capabilities: Option<&Value>) -> Result<Vec<String>, String> {
    let Some(capabilities) = capabilities else {
        return Ok(Vec::new());
    };
    let object = capabilities
        .as_object()
        .ok_or("nsh.json capabilities must be an object.")?;
    if object.keys().any(|key| key != "host") {
        return Err("nsh.json capabilities in a draft holds only host: a draft asks for host capabilities, which you allow in Settings.".into());
    }
    object
        .get("host")
        .map_or(Ok(&Vec::new()), |host| {
            host.as_array()
                .ok_or("nsh.json capabilities.host must be a list.")
        })?
        .iter()
        .map(|name| {
            name.as_str()
                .map(str::to_owned)
                .ok_or_else(|| "nsh.json capabilities.host holds names.".to_owned())
        })
        .collect()
}

/// Checks the draft in `dir`, `app_id`, before nsh runs it.
pub(crate) fn before_run(dir: &Path, app_id: &str) -> Result<(), String> {
    check_folder(dir, dir)?;
    let files = crate::drafts::list_files(dir)?;
    let manifests: Vec<_> = files
        .iter()
        .filter(|entry| is_manifest(&entry.path))
        .collect();
    let [manifest_file] = manifests.as_slice() else {
        return Err("A draft must have exactly one nsh.json manifest.".into());
    };
    let text = read(dir, &manifest_file.path)?;
    manifest(&text, app_id)?;
    let written = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    if written["id"].as_str() != Some(app_id) {
        return Err(format!("nsh.json must keep the id {app_id}."));
    }
    for entry in files {
        check_file(dir, &entry.path)?;
    }
    Ok(())
}

/// Checks one file of the draft: a `tsconfig.json`, or the imports and
/// shaders of a source file.
fn check_file(dir: &Path, path: &RelPath) -> Result<(), String> {
    let text = read(dir, path)?;
    if is_tsconfig(path) {
        check_tsconfig(&text)?;
    }
    if is_source(path) {
        check_imports(path, &text)?;
        check_shaders(path, &text)?;
    }
    Ok(())
}

fn read(dir: &Path, path: &RelPath) -> Result<String, String> {
    crate::drafts::read_file(dir, path)
}

fn is_source(path: &RelPath) -> bool {
    let name = path.components().last().map_or("", String::as_str);
    name.rsplit_once('.').is_some_and(|(_, extension)| {
        SOURCE_EXTENSIONS
            .iter()
            .any(|allowed| extension.eq_ignore_ascii_case(allowed))
    })
}

fn is_tsconfig(path: &RelPath) -> bool {
    path.is("tsconfig.json")
}

fn is_manifest(path: &RelPath) -> bool {
    path.is(MANIFEST)
}

/// Refuses a symlink, a refused name, or a hidden name other than the
/// draft's own `.nsh` folder, anywhere under `folder`. Folders are walked
/// one at a time, without recursion.
pub(crate) fn check_folder(draft: &Path, folder: &Path) -> Result<(), String> {
    let mut folders = vec![folder.to_path_buf()];
    while let Some(folder) = folders.pop() {
        let entries = fs::read_dir(&folder).map_err(|error| error.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|error| error.to_string())?;
            if let Some(inner) = check_entry(draft, &folder, &entry)? {
                folders.push(inner);
            }
        }
    }
    Ok(())
}

/// Refuses one entry of `folder` that is a symlink, hidden or a refused
/// name; a folder to walk next, if the entry is one.
fn check_entry(
    draft: &Path,
    folder: &Path,
    entry: &fs::DirEntry,
) -> Result<Option<PathBuf>, String> {
    let name = entry.file_name().to_string_lossy().into_owned();
    let path = entry.path();
    if folder == draft && name == ".nsh" {
        return Ok(None);
    }
    let meta = fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "{} is a symlink. Drafts never follow symlinks; remove it.",
            path.display()
        ));
    }
    if name.starts_with('.') {
        return Err(format!(
            "{} is hidden. A draft holds no hidden files; remove it.",
            path.display()
        ));
    }
    if let Some(reason) = refused_name(&name) {
        return Err(format!(
            "{} cannot be in a draft: {reason}. Remove it.",
            path.display()
        ));
    }
    if !representable_entry(draft, &path) {
        return Err(format!(
            "{} cannot be represented as a draft path.",
            path.display()
        ));
    }
    if meta.is_dir() {
        return Ok(Some(path));
    }
    if !meta.file_type().is_file() {
        return Err(format!("{} is not a plain file or folder.", path.display()));
    }
    if linked_file(&meta) {
        return Err(format!(
            "{} has multiple links; drafts refuse linked files.",
            path.display()
        ));
    }
    Ok(None)
}

fn representable_entry(draft: &Path, path: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(draft) else {
        return false;
    };
    let parts: Option<Vec<&str>> = relative
        .components()
        .map(|component| component.as_os_str().to_str())
        .collect();
    parts.is_some_and(|parts| RelPath::parse(&parts.join("/")).is_ok())
}

#[cfg(unix)]
fn linked_file(metadata: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt as _;
    metadata.nlink() != 1
}

#[cfg(not(unix))]
fn linked_file(_metadata: &fs::Metadata) -> bool {
    false
}

/// nsh's generated configuration, the only one a draft's may extend.
const NSH_TSCONFIG: &str = "./.nsh/tsconfig.json";

/// Refuses a `tsconfig.json` that maps imports elsewhere, extends another
/// file than nsh's or includes files outside the draft.
fn check_tsconfig(text: &str) -> Result<(), String> {
    let value: Value = serde_json::from_str(text)
        .map_err(|_| "tsconfig.json in a draft must be plain JSON.".to_owned())?;
    let options = &value["compilerOptions"];
    if let Some(key) = ["paths", "baseUrl", "rootDirs", "typeRoots"]
        .into_iter()
        .find(|key| !options[key].is_null())
    {
        return Err(format!(
            "tsconfig.json in a draft cannot set {key}: imports name nsh or files in the draft."
        ));
    }
    if value
        .get("extends")
        .is_some_and(|extends| extends != NSH_TSCONFIG)
    {
        return Err(format!(
            "tsconfig.json in a draft extends only {NSH_TSCONFIG}."
        ));
    }
    let outside = ["include", "files"].into_iter().any(|key| {
        value[key].as_array().is_some_and(|entries| {
            entries.iter().any(|entry| {
                entry.as_str().is_none_or(|entry| {
                    entry.starts_with('/') || entry.split('/').any(|part| part == "..")
                })
            })
        })
    });
    if outside {
        return Err("tsconfig.json in a draft includes only files inside the draft.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;
