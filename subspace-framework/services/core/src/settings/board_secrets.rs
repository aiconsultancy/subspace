//! Declared secret keys of native Space settings within the private Settings
//! transaction. A Space's settings live in its own file
//! ([`crate::config::board_file`]); its secrets never reach its editor.

use serde_json::{Map, Value};

use super::{SettingsError, SettingsFile, board_error};

impl SettingsFile {
    /// Opens a Space's settings file for this transaction. Declared secret
    /// keys never leave this file in the returned editor values.
    pub fn open_board_settings(
        &mut self,
        id: &str,
        secret_keys: &[&str],
    ) -> Result<Map<String, Value>, SettingsError> {
        if let Some(keys) = self.secrets.get(id) {
            return if keys
                .iter()
                .map(String::as_str)
                .eq(secret_keys.iter().copied())
            {
                Ok(self.board_settings_values(id))
            } else {
                Err(SettingsError::Invalid)
            };
        }
        self.open_board_file(id)?;
        if let Some(board) = self.boards.get_mut(id)
            && !crate::private_file::is_owner_only(board.path()).unwrap_or(false)
        {
            board.remove_keys(secret_keys);
        }
        let secrets = secret_keys.iter().map(|key| (*key).to_owned()).collect();
        self.secrets.insert(id.to_owned(), secrets);
        Ok(self.board_settings_values(id))
    }

    /// Rejects Save if an opened file with previously trusted secrets is no
    /// longer owner-only, even if its contents have not changed.
    pub fn check_board_permissions(&self) -> Result<(), SettingsError> {
        for (id, keys) in &self.secrets {
            let Some(board) = self.boards.get(id) else {
                continue;
            };
            if keys.iter().any(|key| board.values().contains_key(key))
                && !crate::private_file::is_owner_only(board.path()).unwrap_or(false)
            {
                return Err(board_error(board.path(), SettingsError::Stale));
            }
        }
        Ok(())
    }

    /// The opened Space's non-secret settings, safe to send to its editor.
    pub fn board_settings_values(&self, id: &str) -> Map<String, Value> {
        let mut values = self.board_file_values(id);
        if let Some(secrets) = self.secrets.get(id) {
            values.retain(|key, _| !secrets.contains(key));
        }
        values
    }

    /// Whether a declared secret is saved in an owner-only file. Its value
    /// is never returned. An insecure file's token is not honoured.
    pub fn board_settings_secret_present(&self, id: &str, key: &str) -> bool {
        let Some(secrets) = self.secrets.get(id) else {
            return false;
        };
        let path = self.board_path(id);
        secrets.iter().any(|secret| secret == key)
            && crate::private_file::is_owner_only(&path).unwrap_or(false)
            && self
                .board_file_values(id)
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|value| !value.trim().is_empty())
    }
}

/// A missing secret key keeps it; null clears it; a nonblank string replaces
/// it. Non-secret keys retain the per-Space editor's normal JSON semantics.
pub(super) fn apply(
    root: &mut Map<String, Value>,
    changes: &Map<String, Value>,
    secret_keys: &[String],
) -> Result<(), SettingsError> {
    for (key, value) in changes {
        if secret_keys.contains(key) {
            match value {
                Value::Null => {
                    root.remove(key);
                }
                Value::String(text) if !text.trim().is_empty() => {
                    root.insert(key.clone(), value.clone());
                }
                _ => {
                    return Err(SettingsError::Validation {
                        field: "Space secret",
                        reason: "a replacement must be a nonblank string",
                    });
                }
            }
        } else {
            root.insert(key.clone(), value.clone());
        }
    }
    Ok(())
}
