//! The connection file: `connection.json` beside the app's `config.json`,
//! which points a downloaded build at a hosted API and identity provider
//! without rebuilding. It holds the settings the `SUBSPACE_*` run-time
//! variables override ([`crate::launch`]), under their build config names,
//! with the same rules. A variable wins over the file, and the file over
//! the built-in value; a setting the file leaves out falls through. Without
//! the file nothing changes.
//!
//! It holds public addresses and client IDs only, never a secret. It cannot
//! change what the build fixed: its backend, branding or update source.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use serde_json::Value;
use subspace_framework::product::ProductDescriptor;

use crate::launch::Failure;

/// The file's name, beside `config.json`.
pub(crate) const FILE_NAME: &str = "connection.json";

/// Each setting the file can hold, and the run-time variable it stands for.
pub(crate) const SETTINGS: [(&str, &str); 13] = [
    ("api_url", crate::launch::API_URL),
    ("nett_api_url", crate::launch::NETT_API_URL),
    ("identity_provider", crate::launch::PROVIDER),
    ("workos_client_id", crate::launch::WORKOS_CLIENT_ID),
    ("workos_api_url", crate::launch::WORKOS_API_URL),
    ("workos_redirect_port", crate::launch::WORKOS_REDIRECT_PORT),
    ("entra_tenant_id", crate::launch::ENTRA_TENANT_ID),
    ("entra_client_id", crate::launch::ENTRA_CLIENT_ID),
    ("entra_authority", crate::launch::ENTRA_AUTHORITY),
    ("entra_api_scope", crate::launch::ENTRA_API_SCOPE),
    ("dev_email", crate::launch::DEV_EMAIL),
    ("dev_name", crate::launch::DEV_NAME),
    ("dev_organisation", crate::launch::DEV_ORGANISATION),
];

/// Build settings the file names but cannot change.
const FIXED: [&str; 5] = [
    "api_backend",
    "organization_name",
    "title_prefix",
    "about_logo",
    "update",
];

/// The settings one connection file holds, as `(variable, value)` pairs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Connection {
    pub path: PathBuf,
    pub values: BTreeMap<&'static str, String>,
    pub transport: PairingTransport,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum PairingTransport {
    #[default]
    Embedded,
    System,
}

impl Connection {
    /// The settings as run-time variables, for [`crate::launch::resolve`].
    pub(crate) fn variables(&self) -> impl Iterator<Item = (String, String)> + '_ {
        self.values
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.clone()))
    }
}

/// Reads the file at `path`: `None` when there is none, or why it cannot be
/// used, naming the setting.
pub(crate) fn read(path: &Path) -> Result<Option<Connection>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("The file cannot be read: {error}.")),
    };
    parse(path, &text).map(Some)
}

/// The settings in `text`: a JSON object of strings, the redirect port also
/// as a number. Their values are checked after the run's variables apply.
pub(crate) fn parse(path: &Path, text: &str) -> Result<Connection, String> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| format!("The file is not valid JSON: {error}."))?;
    let Value::Object(mut entries) = value else {
        return Err("The file must hold one JSON object, such as {\"api_url\": \"https://api.example.com\"}.".into());
    };
    let transport = match entries.remove("pairing_transport") {
        None => PairingTransport::Embedded,
        Some(Value::String(value)) if value == "embedded" => PairingTransport::Embedded,
        Some(Value::String(value)) if value == "system" => PairingTransport::System,
        Some(_) => return Err("pairing_transport must be \"embedded\" or \"system\".".into()),
    };
    let values = entries
        .iter()
        .map(|(key, value)| setting(key, value))
        .collect::<Result<_, _>>()?;
    Ok(Connection {
        path: path.to_owned(),
        values,
        transport,
    })
}

/// One entry: its variable and its value as text, or why it is refused.
fn setting(key: &str, value: &Value) -> Result<(&'static str, String), String> {
    let Some((_, variable)) = SETTINGS.iter().find(|(name, _)| *name == key) else {
        return Err(unknown(key));
    };
    // Only the shape is checked here: values are checked once the run's
    // variables are applied, so a variable can correct one.
    let text = match value {
        Value::String(text) => text.clone(),
        Value::Number(number) if key == "workos_redirect_port" => number.to_string(),
        _ => return Err(format!("The setting {key} must be text.")),
    };
    Ok((variable, text))
}

fn unknown(key: &str) -> String {
    if FIXED.contains(&key) {
        format!("The setting {key} is fixed when the app is built; this file cannot change it.")
    } else {
        format!("{key} is not a setting this file holds.")
    }
}

/// Whether a failed launch's `message` is the file's: it names a setting
/// whose value came from the file, or names none a variable set while the
/// file alone fails too.
pub(crate) fn blames_file(
    message: &str,
    file: &BTreeMap<String, String>,
    variables: &BTreeMap<String, String>,
    file_alone_fails: impl FnOnce() -> bool,
) -> bool {
    let from_file = file
        .keys()
        .any(|name| !variables.contains_key(name) && names(message, name));
    let from_variable = variables.keys().any(|name| names(message, name));
    from_file || (!from_variable && file_alone_fails())
}

/// Whether `message` names the variable `name` itself, not a longer one.
fn names(message: &str, name: &str) -> bool {
    message.match_indices(name).any(|(at, _)| {
        !message[at + name.len()..].starts_with(|c: char| c == '_' || c.is_ascii_alphanumeric())
    })
}

/// Where this app keeps its connection file: beside its `config.json`.
/// None when the config folder cannot be found, so the app never reads a
/// file from wherever it was started.
pub(crate) fn locate(descriptor: &ProductDescriptor, version: &str) -> Option<PathBuf> {
    if let Some(directory) = std::env::var_os("SUBSPACE_DESKTOP_DIR") {
        let directory = PathBuf::from(directory);
        return directory.is_absolute().then(|| directory.join(FILE_NAME));
    }
    subspace_framework::shell::prepare_context(descriptor.clone(), version)
        .ok()
        .map(|context| subspace_framework::shell::config_file(&context).with_file_name(FILE_NAME))
}

/// Says why the app cannot start: in a window the desktop app shows until
/// the person quits, or on standard error for a command.
pub(crate) fn report(app_name: &str, failure: &Failure, desktop: bool) -> ExitCode {
    let title = format!("{app_name} cannot start");
    let detail = describe(failure);
    if desktop {
        return subspace_framework::shell::report_startup_failure(app_name, &title, &detail);
    }
    eprintln!("{detail}");
    ExitCode::FAILURE
}

/// The failure in words a person can act on: the file and setting, or the
/// run-time variable, and what to do.
pub(crate) fn describe(failure: &Failure) -> String {
    match failure {
        Failure::File(path, message) => format!(
            "The connection file {} has a problem: {message} Correct or remove the file, then open the app again.",
            path.display()
        ),
        Failure::Environment(message) => format!(
            "{message} The setting comes from a SUBSPACE_ environment variable or the app's build."
        ),
        Failure::MissingPairingNetwork(profile) => format!(
            "Missing Headscale profile: embedded-network.json.\n\n\
             On a paired computer, choose Settings → Headscale → Create device invite. \
             Run subspace --import-enrolment <file> on this device, then reopen Subspace.\n\n\
             Already using Tailscale or Cloudflare WARP? Connect it, set \"pairing_transport\": \
             \"system\" in connection.json, and place a sign-in invite beside it as device-invite.\n\n\
             Missing file: {}",
            profile.join("embedded-network.json").display(),
        ),
        Failure::HeadscaleStartup(path, message) => {
            format!("{message}\n\nHeadscale profile: {}", path.display())
        }
        Failure::Pairing(profile, error) => format!(
            "Could not pair this device using the profile at {}.\n\n{}",
            profile.display(),
            error.message
        ),
        Failure::ConnectionSetup(profile, message) => {
            format!("{message}\n\nProfile: {}", profile.display())
        }
    }
}

/// `message`, from the launch rules, in the file's words: its setting
/// names instead of the variables'.
pub(crate) fn in_file_terms(message: &str) -> String {
    let mut message = message
        .replace("Unset ", "Remove ")
        .replace(" and start again", "");
    // Longest first, so SUBSPACE_API_URL never rewrites part of another.
    let mut names = SETTINGS;
    names.sort_by_key(|(_, variable)| std::cmp::Reverse(variable.len()));
    for (key, variable) in names {
        message = message
            .replace(variable, key)
            .replace(&format!("{key} or {key}"), key);
    }
    message
}

#[cfg(test)]
mod tests {
    use super::{PairingTransport, describe, in_file_terms, parse, read};
    use crate::launch::Failure;
    use std::path::Path;

    const FILE: &str = "/fixture/subspace/connection.json";

    #[test]
    fn the_file_holds_strings_under_the_build_config_names() {
        let values = parse(
            Path::new(FILE),
            r#"{"api_url": "https://api.example.com", "identity_provider": "workos",
                "workos_client_id": "client_01ABC", "workos_redirect_port": 8787}"#,
        )
        .unwrap()
        .values;
        assert_eq!(values["SUBSPACE_API_URL"], "https://api.example.com");
        assert_eq!(values["SUBSPACE_IDENTITY_PROVIDER"], "workos");
        assert_eq!(values["SUBSPACE_WORKOS_REDIRECT_PORT"], "8787");
        assert!(parse(Path::new(FILE), "{}").unwrap().values.is_empty());
    }

    #[test]
    fn a_bad_file_says_which_setting_and_why() {
        for (text, says) in [
            ("{", "not valid JSON"),
            ("[]", "one JSON object"),
            (
                r#"{"api_backend": "nett"}"#,
                "api_backend is fixed when the app is built",
            ),
            (r#"{"title_prefix": "Example"}"#, "title_prefix is fixed"),
            (
                r#"{"apiUrl": "https://api.example.com"}"#,
                "apiUrl is not a setting",
            ),
            (r#"{"api_url": 3}"#, "api_url must be text"),
            (r#"{"workos_redirect_port": true}"#, "must be text"),
            (
                r#"{"pairing_transport": "auto"}"#,
                "pairing_transport must be",
            ),
        ] {
            let error = parse(Path::new(FILE), text).unwrap_err();
            assert!(error.contains(says), "{text}: {error}");
        }
    }

    #[test]
    fn pairing_uses_headscale_unless_the_file_explicitly_selects_system_routing() {
        let path = Path::new(FILE);
        assert_eq!(
            parse(path, "{}").unwrap().transport,
            PairingTransport::Embedded
        );
        assert_eq!(
            parse(path, r#"{"pairing_transport": "system"}"#)
                .unwrap()
                .transport,
            PairingTransport::System,
        );
        let message = describe(&Failure::MissingPairingNetwork("/fixture/subspace".into()));
        assert!(message.contains("/fixture/subspace/embedded-network.json"));
        assert!(message.contains("--import-enrolment"));
        assert!(message.contains("Cloudflare WARP"));
        assert!(!message.contains("Correct or remove"));
    }

    #[test]
    fn a_missing_file_is_no_file() {
        let folder = tempfile::tempdir().unwrap();
        assert_eq!(read(&folder.path().join("connection.json")), Ok(None));
        let file = folder.path().join("connection.json");
        std::fs::write(&file, r#"{"api_url": "https://api.example.com"}"#).unwrap();
        let connection = read(&file).unwrap().unwrap();
        assert_eq!(connection.path, file);
        assert_eq!(connection.variables().count(), 1);
    }

    #[test]
    fn launch_messages_name_the_file_s_settings() {
        assert_eq!(
            in_file_terms("Unset SUBSPACE_API_URL, SUBSPACE_IDENTITY_PROVIDER and start again."),
            "Remove api_url, identity_provider."
        );
        assert_eq!(
            in_file_terms("(nett_api_url or SUBSPACE_NETT_API_URL)"),
            "(nett_api_url)"
        );
    }
}
