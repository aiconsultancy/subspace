# Settings editors

A native Space supplies `Dashboard::settings_editor()` to place its own
non-secret controls inside the shell's Settings draft. The shell owns Save,
Cancel, dirty-state tracking and persistence. The editor owns validation.

## Where settings live

A Space's settings live in its own file,
`<config directory>/<Space id>/config.json`. The host loads it into
`Config::board_settings` at startup, and `Services::board_config_file(id)`
gives its path. A Space declares the secret keys it keeps in that file:

```rust
use subspace_framework::dashboard::settings::{
    ConnectionField, ConnectionSettings, SecretField,
};

// Implement this method on the Space's Dashboard.
fn connection_settings() -> ConnectionSettings {
    const FIELDS: &[ConnectionField] = &[
        ConnectionField::Secret(
            SecretField::new("token", "Example token")
                .with_env_var("EXAMPLE_TOKEN"),
        ),
    ];
    ConnectionSettings::new(FIELDS)
}
```

Opening or cancelling Settings does not write a file.

The editor factory keeps its existing signature:

```rust,ignore
fn(Map<String, Value>, bool, &mut Window, &mut App) -> SettingsEditor
```

The map contains the file's values, with every declared secret key removed.
The boolean is the Space's enabled state. Return only owned non-secret keys
from `BoardSettingsEditor::values()`. Omitted keys stay as they are; `null` is
an ordinary JSON value for non-secret keys. A key's object or array is
replaced as a whole, so return it only when the editor owns it. The shell
ignores secret keys that a custom editor attempts to return. After Save, the
shell mirrors non-secret edited values into `Config::board_settings`. At
startup, the shared `Config::board_settings` map also omits each Space's
declared secret keys; all Spaces and agent tools can receive that config.

## Secret fields

`SecretField::new(key, label)` declares a secret in the Space's file. The
optional `with_env_var(name)` adds help text; it does not read the
environment or change credential precedence. The Space owns that resolution.
It must honour a saved token only when `private_file::is_owner_only(path)` is
true.

The shell uses the shared secret row:

- A saved value is never loaded into an input or stored in a UI snapshot.
- Blank input keeps the value. Clear enables replacement or stages deletion.
- Save writes a replacement or deletion and empties the new input.
- Cancel leaves the file unchanged. A disabled Space locks the row.

The shell's private `SettingsFile` holds the original JSON. Saving merges
owned keys into it and preserves unknown keys everywhere else. The main
file and each changed per-Space file are checked for external edits before
any write. Immediate web Space changes refresh the main file's snapshot while
retaining the open per-Space snapshots and secret declarations. Invalid edits,
stale files, and a loss of owner-only permissions on a file opened with saved
secrets stop Save. Writes use the existing atomic owner-only file writer
(0600 on Unix). As with the existing multi-file editor, an I/O failure during
writing can leave earlier files saved; Settings reports the failure rather than
claiming success.

If a per-Space file is not owner-only when Settings opens it, its declared
secret values are ignored and are not carried into a later owner-only write.
Other valid settings and unknown keys remain available to the Space.

For a non-secret connection status, render the line in the Space's
`BoardSettingsEditor` view using Space-owned background state. Keep tokens out
of status text and do not perform I/O in render.

## Private transaction API

The shell uses these `core::settings::SettingsFile` methods:

```rust,ignore
fn open_board_settings(
    &mut self, id: &str, secret_keys: &[&str],
) -> Result<Map<String, Value>, SettingsError>;
fn board_settings_values(&self, id: &str) -> Map<String, Value>;
fn board_settings_secret_present(&self, id: &str, key: &str) -> bool;
```

Edits stay keyed by Space ID in `ServiceSettings::board_files`. For declared
secrets only, omission means Keep, a nonblank string means Replace, and
`null` means Clear. Those edit maps contain only newly entered secrets, never
saved ones. Keep the transaction and its raw file contents outside UI state.
