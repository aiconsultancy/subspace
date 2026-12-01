# Space secrets in the per-Space settings file

## Intent

A Space that needs a secret, such as an API token, should keep it in its own
settings file and edit it in the shell's Settings draft, with the same Save,
Cancel and masking as the shell's own secrets.

## Spec

- A Space declares the secret keys it keeps in
  `<config directory>/<Space id>/config.json` through a `SecretField` in its
  `ConnectionSettings`, optionally with an environment variable.
- Settings edits each declared secret with a secret field and saves it to
  that file only on Save. Opening or cancelling Settings writes nothing.
- The Space's settings editor and the app's shared `Config` receive the
  file's values without the declared secret keys.
- Saving other settings does not adopt a secret from a file that lacked
  owner-only access.
- Immediate web Space changes preserve the open native Space file snapshots and
  secret declarations. Losing owner-only access to a file opened with saved
  secrets blocks Save.
- `core::config::load_with_boards` requires the Space ID and its declared
  secret keys for each Space.
- `docs/settings.md` describes where settings live and how secrets are
  edited.

## Delivery

Core and shell tests cover reading, writing and removing secrets, the
editor's map without them, and Cancel. They also cover Keep, Replace and Clear
after a web Space change, live config redaction, and permission-only conflicts.
No Space in this repository declares a secret yet.

## Tasks

- [x] `SecretField`, the per-Space secret store and the Settings field.
- [x] Settings editors guide and the board checklist.
