use subspace_core::http::Error;

use crate::validate;

/// The full repository-relative path bound for a folder and for every listed
/// entry. `tree` uses the same bound for its `ls-tree` output record.
pub(super) const MAX_PATH_BYTES: usize = 4096;

pub(super) fn folder(folder: &str) -> Result<(), Error> {
    if folder.is_empty()
        || folder.len() > MAX_PATH_BYTES
        || folder
            .chars()
            .any(|c| c.is_control() || matches!(c, '\\' | ':'))
        || folder.split('/').any(invalid_component)
    {
        return Err(validate::invalid(
            "Select a nonempty repository-relative folder path without parent traversal or Git metadata.",
        ));
    }
    Ok(())
}

fn invalid_component(component: &str) -> bool {
    let stem = component
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    component.is_empty()
        || component == "."
        || component == ".."
        || component.eq_ignore_ascii_case(".git")
        || component.ends_with(['.', ' '])
        || matches!(
            stem.as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM0"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT0"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        )
}

pub(super) fn pattern(folder: &str) -> String {
    let mut pattern = String::from("/");
    for character in folder.chars() {
        if matches!(character, '*' | '?' | '[' | ']' | '\\' | '!' | '#') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push_str("/\n");
    pattern
}
