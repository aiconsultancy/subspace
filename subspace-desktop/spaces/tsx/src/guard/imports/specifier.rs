//! Allowed module names and relative paths within a draft.

use crate::drafts::RelPath;
use crate::guard::refused_name;

/// A plain module literal has two matching quotes and no escape sequences.
pub(super) fn unquote(text: &str) -> Option<&str> {
    let quote = text.chars().next()?;
    if !matches!(quote, '\'' | '"') || text.contains('\\') {
        return None;
    }
    text.strip_prefix(quote)?.strip_suffix(quote)
}

/// Whether `specifier`, imported from `from`, is nsh or a file in the draft.
pub(super) fn check(from: &RelPath, specifier: &str) -> Result<(), String> {
    let nsh = specifier == "nsh" || specifier.starts_with("nsh/");
    let relative = specifier.starts_with("./") || specifier.starts_with("../");
    if nsh || (relative && stays_inside(from, specifier)) {
        return Ok(());
    }
    Err(format!(
        "{from} imports \"{specifier}\". A draft imports only nsh's modules (nsh, nsh/...) and its own files (./ or ../ inside the draft)."
    ))
}

/// Whether the relative `specifier`, from the folder of `from`, names a
/// file inside the draft through no hidden, refused or odd part.
fn stays_inside(from: &RelPath, specifier: &str) -> bool {
    let components = from.components();
    let mut depth = components.len() - 1;
    for part in specifier.split('/') {
        match part {
            "." => {}
            ".." if depth == 0 => return false,
            ".." => depth -= 1,
            "" => return false,
            part if part.starts_with('.') || part.contains(['\\', ':']) => return false,
            part if refused_name(part).is_some() => return false,
            _ => depth += 1,
        }
    }
    true
}
