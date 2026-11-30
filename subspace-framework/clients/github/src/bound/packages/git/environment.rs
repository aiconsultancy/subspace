use std::ffi::OsString;
use std::path::Path;
use std::process::{Command, Stdio};

use base64::Engine;
use subspace_core::path::network::is_network_variable;

use super::Checkout;

pub(super) fn command(tool: &Path, request: &Checkout<'_>, arguments: &[&str]) -> Command {
    let mut command = Command::new(tool);
    command
        .args(arguments)
        .current_dir(request.destination)
        .env_clear()
        .envs(inherited())
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", null_file())
        .env("GIT_CONFIG_SYSTEM", null_file())
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    install_config(&mut command, request);
    super::process::configure(&mut command);
    command
}

pub(super) fn inherited() -> Vec<(OsString, OsString)> {
    std::env::vars_os()
        .filter(|(name, _)| {
            let name = name.to_string_lossy();
            matches!(
                name.to_ascii_uppercase().as_str(),
                "PATH"
                    | "PATHEXT"
                    | "SYSTEMROOT"
                    | "WINDIR"
                    | "SYSTEMDRIVE"
                    | "COMSPEC"
                    | "TMPDIR"
                    | "TEMP"
                    | "TMP"
            ) || is_network_variable(&name)
        })
        .collect()
}

fn install_config(command: &mut Command, request: &Checkout<'_>) {
    let mut config = restrictions();
    let basic = base64::engine::general_purpose::STANDARD.encode(format!(
        "x-access-token:{}",
        request.credential.value.expose()
    ));
    config.push((
        "http.https://github.com/.extraHeader",
        format!("Authorization: Basic {basic}"),
    ));
    #[cfg(test)]
    if request.local_test {
        config.push(("protocol.file.allow", "always".into()));
    }
    command.env("GIT_CONFIG_COUNT", config.len().to_string());
    for (ix, (key, value)) in config.into_iter().enumerate() {
        command.env(format!("GIT_CONFIG_KEY_{ix}"), key);
        command.env(format!("GIT_CONFIG_VALUE_{ix}"), value);
    }
}

fn restrictions() -> Vec<(&'static str, String)> {
    [
        ("credential.helper", ""),
        ("credential.interactive", "false"),
        ("core.hooksPath", null_file()),
        ("core.attributesFile", null_file()),
        ("core.fsmonitor", "false"),
        ("core.untrackedCache", "false"),
        ("core.autocrlf", "false"),
        ("core.symlinks", "false"),
        ("core.protectHFS", "true"),
        ("core.protectNTFS", "true"),
        ("submodule.recurse", "false"),
        ("fetch.recurseSubmodules", "false"),
        ("protocol.allow", "never"),
        ("protocol.https.allow", "always"),
        ("http.followRedirects", "false"),
        ("http.extraHeader", ""),
        ("http.sslVerify", "true"),
        ("http.lowSpeedLimit", "1"),
        ("http.lowSpeedTime", "30"),
        ("maintenance.auto", "false"),
        ("gc.auto", "0"),
    ]
    .into_iter()
    .map(|(key, value)| (key, value.into()))
    .collect()
}

pub(super) fn null_file() -> &'static str {
    if cfg!(windows) { "NUL" } else { "/dev/null" }
}
