//! A draft's name and the relative paths of its files, each checked before
//! anything touches the file system: no `..`, no absolute path, no hidden
//! name, no separator inside a component.

/// The longest draft name.
const NAME_MAX: usize = 40;
/// The longest component of a file path.
const COMPONENT_MAX: usize = 100;
/// The deepest file path.
const DEPTH_MAX: usize = 8;

/// A draft's folder name: a lower-case letter, then lower-case letters,
/// digits and dashes. It is also the end of the draft's app ID.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct Name(String);

impl Name {
    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        let mut chars = text.chars();
        let first_ok = chars.next().is_some_and(|first| first.is_ascii_lowercase());
        let rest_ok = chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
        if first_ok && rest_ok && text.len() <= NAME_MAX {
            Ok(Self(text.to_owned()))
        } else {
            Err(format!(
                "\"{text}\" is not a draft name: use a lower-case letter, then up to {} lower-case letters, digits or dashes.",
                NAME_MAX - 1
            ))
        }
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

// qual:allow(dry, boilerplate) reason: "std has no derive for Display; a name shows as its text."
impl std::fmt::Display for Name {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// A file path inside a draft, as `/`-separated components.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct RelPath(Vec<String>);

impl RelPath {
    pub(crate) fn parse(text: &str) -> Result<Self, String> {
        let parts: Vec<&str> = text.split('/').collect();
        if parts.len() > DEPTH_MAX || !parts.iter().all(|part| component_ok(part)) {
            return Err(format!(
                "\"{text}\" is not a file in a draft: use a relative path such as src/App.tsx, without .., hidden names or backslashes."
            ));
        }
        Ok(Self(parts.into_iter().map(str::to_owned).collect()))
    }

    /// Whether this is the file `name`, ignoring case, as macOS's file
    /// system does.
    pub(crate) fn is(&self, name: &str) -> bool {
        self.to_string().eq_ignore_ascii_case(name)
    }

    pub(crate) fn components(&self) -> &[String] {
        &self.0
    }

    /// The path under `base`.
    pub(crate) fn under(&self, base: &std::path::Path) -> std::path::PathBuf {
        self.0
            .iter()
            .fold(base.to_path_buf(), |path, part| path.join(part))
    }

    /// The code editor's language for the file's extension.
    pub(crate) fn language(&self) -> &'static str {
        let name = self.0.last().map_or("", String::as_str);
        let extension = name
            .rsplit_once('.')
            .map(|(_, extension)| extension.to_ascii_lowercase());
        match extension.as_deref() {
            Some("tsx") => "tsx",
            Some("ts") => "typescript",
            Some("js" | "jsx" | "mjs") => "javascript",
            Some("json") => "json",
            Some("md") => "markdown",
            Some("css") => "css",
            _ => "text",
        }
    }
}

// qual:allow(dry, boilerplate) reason: "std has no derive for Display; a path shows as its components joined by slashes."
impl std::fmt::Display for RelPath {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0.join("/"))
    }
}

/// Whether `part` is one plain, visible file or folder name.
fn component_ok(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= COMPONENT_MAX
        && !part.starts_with('.')
        && !part.ends_with(['.', ' '])
        && !part.contains(['\\', '\0', ':', '<', '>', '"', '|', '?', '*'])
        && !part.chars().any(|character| character <= '\u{1f}')
        && !windows_device_name(part)
}

/// Windows resolves these names as devices rather than ordinary files,
/// including when an extension is present.
fn windows_device_name(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .unwrap_or(part)
        .trim_end_matches(['.', ' ']);
    let upper = stem.to_ascii_uppercase();
    matches!(
        upper.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || ["COM", "LPT"].into_iter().any(|prefix| {
        upper.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}
