//! App-owned subject kind registration, shared by every store in the process.

use std::collections::BTreeSet;
use std::io;
use std::sync::{Mutex, PoisonError};

const MAX_KIND_CHARS: usize = 64;
static APP_KINDS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Register an app-owned kind before loading tasks or starting Spaces.
/// Names are 1-64 ASCII characters, start with a lower-case letter, and contain
/// only lower-case letters, digits and hyphens. Registration is idempotent and
/// lasts for the process; `chat` and `other` are always registered.
// qual:api - Registration belongs to app startup outside the Framework.
pub fn register_subject_kind(kind: &str) -> io::Result<()> {
    if !valid_kind(kind) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid agent subject kind.",
        ));
    }
    APP_KINDS
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(kind.to_owned());
    Ok(())
}

/// Whether the built-in kinds or the app's registration permit this kind.
pub fn is_registered_subject_kind(kind: &str) -> bool {
    matches!(kind, "chat" | "other")
        || APP_KINDS
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .contains(kind)
}

pub(super) fn valid_kind(kind: &str) -> bool {
    (1..=MAX_KIND_CHARS).contains(&kind.len())
        && kind.as_bytes()[0].is_ascii_lowercase()
        && kind
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

#[cfg(test)]
mod tests {
    use super::{is_registered_subject_kind, register_subject_kind};

    #[test]
    fn registration_is_validated_idempotent_and_keeps_builtins() {
        for kind in [
            "",
            "Example-finding",
            "example:finding",
            "example/finding",
            "1finding",
            &"a".repeat(65),
        ] {
            assert!(register_subject_kind(kind).is_err(), "{kind}");
        }
        register_subject_kind("example-finding").unwrap();
        register_subject_kind("example-finding").unwrap();
        assert!(is_registered_subject_kind("example-finding"));
        assert!(is_registered_subject_kind("chat"));
        assert!(is_registered_subject_kind("other"));
        assert!(!is_registered_subject_kind("not-registered"));
    }
}
