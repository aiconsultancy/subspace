//! Startup recovery for a paired install: which pairing failures the
//! startup window can fix, and saving the person's choice of route and
//! invite to the profile. It never deletes or resets a device identity,
//! never treats an unreadable identity or settings file as empty, and
//! never overrides a setting a run-time variable pins.
mod classify;
mod revision;
#[cfg(test)]
mod tests;
mod write;

use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use subspace_framework::product::ProductDescriptor;
use url::Url;

use self::classify::{
    PAIRING, Settings, effective_address, https_api, read_settings, same_origin, transport_of,
};
use self::revision::Revision;
use crate::connection::{self, PairingTransport};
pub(crate) use crate::enrolment::DeviceInvite;
use crate::launch::{self, Failure};

const MAX_SIGN_IN_INVITE_BYTES: u64 = 260;
const PINNED_BY: &str = "the SUBSPACE_API_URL environment variable";

/// What the person chose in the startup window.
#[derive(Debug, Clone)]
pub(crate) enum Choice {
    /// Embedded Headscale, installed from a device invite.
    Embedded(DeviceInvite),
    /// An existing private network: the API address and, unless this device
    /// already has an identity for it, a sign-in invite file.
    System {
        address: String,
        invite: Option<PathBuf>,
    },
}

impl Choice {
    fn transport(&self) -> PairingTransport {
        match self {
            Choice::Embedded(_) => PairingTransport::Embedded,
            Choice::System { .. } => PairingTransport::System,
        }
    }
}

/// A startup failure the window can fix: a snapshot of what it shows, with
/// what it needs to check and save a fix. Nothing here is a credential.
#[derive(Debug, Clone)]
pub(crate) struct Recovery {
    /// The profile folder the fix is saved to.
    pub(crate) profile: PathBuf,
    /// The route the profile uses now.
    pub(crate) transport: PairingTransport,
    /// The API address in effect now.
    pub(crate) address: String,
    /// Whether saving replaces unreadable connection settings, keeping the
    /// original as a backup, which the person must confirm first.
    pub(crate) malformed: bool,
    /// The file needs a repair even if its effective settings do not change.
    pub(crate) needs_repair: bool,
    /// A short reason for the window, without credentials or file edits.
    pub(crate) message: &'static str,
    pub(crate) diagnostic: Option<String>,
    revision: Revision,
    connection: PathBuf,
    pinned: bool,
    environment: Environment,
}

/// The run's variables and build values that decide the effective settings.
#[derive(Debug, Clone, Default)]
struct Environment {
    api_url: Option<String>,
    provider: Option<String>,
    stamped_provider: String,
    stamped_api_url: String,
}

impl Environment {
    fn current() -> Self {
        let (stamped_provider, stamped_api_url) = crate::identity::stamped_connection();
        Self {
            api_url: std::env::var(launch::API_URL).ok(),
            provider: std::env::var(launch::PROVIDER).ok(),
            stamped_provider: stamped_provider.to_owned(),
            stamped_api_url: stamped_api_url.to_owned(),
        }
    }
}

/// Before anything reads the profile at startup, undoes a setup save that
/// was interrupted, or finishes one that committed, so the app never starts
/// on a mixture of old and new settings and invites. Without a journal it
/// does nothing, not even take the profile lock.
pub(crate) fn guard_startup(connection_file: Option<&Path>) -> Result<(), Failure> {
    let Some(profile) = connection_file.and_then(Path::parent) else {
        return Ok(());
    };
    if !write::pending(profile) {
        return Ok(());
    }
    let _lock = crate::pairing::lock_enrolment(profile)
        .map_err(|message| Failure::ConnectionSetup(profile.to_owned(), message))?;
    settle_locked(profile)
}

/// Reconciles any earlier save while the caller holds the profile lock.
pub(crate) fn settle_locked(profile: &Path) -> Result<(), Failure> {
    write::recover(profile).map_err(|message| Failure::ConnectionSetup(profile.to_owned(), message))
}

impl Recovery {
    /// The fix the window offers for `failure`, or `None` when it has none,
    /// such as an unreadable device identity or a variable's setting.
    pub(crate) fn for_failure(
        descriptor: &ProductDescriptor,
        version: &str,
        failure: &Failure,
    ) -> Option<Self> {
        let connection = connection::locate(descriptor, version)?;
        Self::detect(connection, failure, Environment::current())
    }

    /// The window's fix for a missing Headscale profile in the fixture
    /// `profile`, classified as at startup with a fictional paired build and
    /// no run-time variables. `None` only if the profile's connection file
    /// is a link or cannot be read.
    #[cfg(test)]
    pub(crate) fn fixture(profile: &Path) -> Option<Self> {
        let environment = Environment {
            stamped_provider: PAIRING.into(),
            stamped_api_url: "https://api.example.com".into(),
            ..Environment::default()
        };
        let failure = Failure::MissingPairingNetwork(profile.to_owned());
        Self::detect(profile.join(connection::FILE_NAME), &failure, environment)
    }

    #[cfg(test)]
    pub(crate) fn fixture_with_pinned_address(profile: &Path, address: &str) -> Option<Self> {
        let connection = profile.join(connection::FILE_NAME);
        let failure = Failure::File(connection.clone(), "Invalid API address".into());
        let environment = Environment {
            api_url: Some(address.into()),
            stamped_provider: PAIRING.into(),
            ..Environment::default()
        };
        Self::detect(connection, &failure, environment)
    }

    fn detect(connection: PathBuf, failure: &Failure, environment: Environment) -> Option<Self> {
        let profile = connection.parent()?.to_owned();
        let revision = Revision::read(&profile);
        let settings = read_settings(&connection).ok()?;
        let message = classify::problem(&profile, &connection, &settings, &environment, failure)?;
        let map = settings.map();
        let address = effective_address(&environment, map).trim().to_owned();
        if environment.api_url.is_some() && !https_api(&address) {
            return None;
        }
        Some(Self {
            profile,
            transport: map.map_or(PairingTransport::Embedded, transport_of),
            address,
            malformed: matches!(settings, Settings::Malformed),
            needs_repair: matches!(settings, Settings::Repairable(_)),
            message,
            diagnostic: classify::diagnostic(failure),
            revision,
            connection,
            pinned: environment.api_url.is_some(),
            environment,
        })
    }

    /// Where the address is set when the window cannot change it.
    pub(crate) fn address_source(&self) -> Option<&str> {
        self.pinned.then_some(PINNED_BY)
    }

    /// Whether pairing with `address` needs a sign-in invite: no readable
    /// paired identity for its origin. An unreadable identity is an error.
    pub(crate) fn requires_sign_in_invite(&self, address: &str) -> Result<bool, String> {
        let origin = self.checked_address(address)?;
        self.needs_invite(&origin)
    }

    fn needs_invite(&self, origin: &Url) -> Result<bool, String> {
        crate::pairing::has_identity(&self.profile, origin)
            .map(|paired| !paired)
            .map_err(|error| error.message)
    }

    /// Reads and checks a device invite, refusing one for another API when
    /// the address is pinned.
    pub(crate) fn read_device_invite(&self, path: &Path) -> Result<DeviceInvite, String> {
        let invite = crate::enrolment::read_device_invite(path)?;
        self.check_destination(&invite)?;
        Ok(invite)
    }

    /// Saves `choice` to the profile as one transaction that either
    /// completes or leaves every file as it was, even across a crash (see
    /// [`guard_startup`]). Only unreadable settings stay as a backup.
    pub(crate) fn save(&self, choice: Choice, confirm_replacement: bool) -> Result<(), String> {
        fs::create_dir_all(&self.profile)
            .map_err(|_| "Could not create the profile folder.".to_owned())?;
        let _lock = crate::pairing::lock_enrolment(&self.profile)?;
        write::recover(&self.profile)?;
        crate::pairing::check_identity_store(&self.profile.join(crate::pairing::IDENTITY_STORE))
            .map_err(|error| error.message)?;
        let transport = choice.transport();
        let (address, invite) = self.prepare(choice)?;
        let settings = read_settings(&self.connection)?;
        let malformed = matches!(settings, Settings::Malformed);
        if malformed && !confirm_replacement {
            return Err(
                "The connection settings cannot be read. Confirm replacing them; the original is kept as a backup."
                    .into(),
            );
        }
        let text = self.connection_text(settings.kept()?, address.as_deref(), transport)?;
        let mut files: Vec<write::File> = invite
            .into_iter()
            .map(|(name, contents)| write::File::new(name, contents, false))
            .collect();
        files.push(write::File::new(connection::FILE_NAME, text, malformed));
        self.revision
            .check(&Revision::read(&self.profile), &files)?;
        write::replace(&self.profile, &files)
    }

    /// The address to write, unless pinned, and the invite files to install.
    fn prepare(
        &self,
        choice: Choice,
    ) -> Result<(Option<String>, Vec<(&'static str, String)>), String> {
        match choice {
            Choice::Embedded(invite) => {
                self.check_destination(&invite)?;
                let address = (!self.pinned).then(|| invite.address().to_owned());
                let api = self.checked_address(invite.address())?;
                let files = invite.files(&api, self.needs_invite(&api)?)?;
                Ok((address, files))
            }
            Choice::System { address, invite } => {
                let api = self.checked_address(&address)?;
                let files = match (self.needs_invite(&api)?, invite) {
                    (true, Some(path)) => {
                        let code = crate::pairing::bind_invite(read_sign_in_invite(&path)?, &api)?;
                        vec![(crate::enrolment::PAIRING_FILE, code)]
                    }
                    (true, None) => {
                        return Err("Choose a sign-in invite for this device. Create one on a paired computer in Settings → Headscale.".into());
                    }
                    (false, _) => Vec::new(),
                };
                Ok(((!self.pinned).then(|| address.trim().to_owned()), files))
            }
        }
    }

    fn check_destination(&self, invite: &DeviceInvite) -> Result<(), String> {
        if !self.pinned || same_origin(invite.address(), &self.address) {
            return Ok(());
        }
        Err(format!(
            "This invite is for {}, but this device uses {}, set by {PINNED_BY}. Choose an invite for {}.",
            invite.address(),
            self.address,
            self.address
        ))
    }

    /// `address` as an HTTPS Subspace API origin this device may use.
    fn checked_address(&self, address: &str) -> Result<Url, String> {
        let address = address.trim();
        if self.pinned && !same_origin(address, &self.address) {
            return Err(format!(
                "The API address is set by {PINNED_BY} and cannot be changed here."
            ));
        }
        Url::parse(address)
            .ok()
            .filter(|_| https_api(address))
            .ok_or_else(|| {
                "Enter the deployment's HTTPS API address, such as https://api.example.com.".into()
            })
    }

    /// The new connection file: the other entries kept, the address and
    /// route set, sign-in by pairing when nothing else selects it, and the
    /// result checked as a whole before anything is written.
    fn connection_text(
        &self,
        mut map: Map<String, Value>,
        address: Option<&str>,
        transport: PairingTransport,
    ) -> Result<String, String> {
        match address {
            Some(address) => {
                map.insert("api_url".into(), address.into());
            }
            // A pinned address wins over the file, but an entry that is not
            // text stops the file loading, so it takes the pinned value.
            None if map.get("api_url").is_some_and(|value| !value.is_string()) => {
                map.insert("api_url".into(), self.address.clone().into());
            }
            None => {}
        }
        if transport == PairingTransport::System || map.contains_key("pairing_transport") {
            let route = match transport {
                PairingTransport::System => "system",
                PairingTransport::Embedded => "embedded",
            };
            map.insert("pairing_transport".into(), route.into());
        }
        if !map.contains_key("identity_provider")
            && self.environment.provider.is_none()
            && self.environment.stamped_provider != PAIRING
        {
            map.insert("identity_provider".into(), PAIRING.into());
        }
        let provider = self
            .environment
            .provider
            .as_deref()
            .or_else(|| map.get("identity_provider").and_then(Value::as_str));
        if provider.is_some_and(|provider| provider.trim() != PAIRING) {
            return Err(
                "This profile no longer uses device pairing. Subspace left the settings unchanged."
                    .into(),
            );
        }
        let text = serde_json::to_string_pretty(&Value::Object(map))
            .map_err(|_| "Could not prepare the connection settings.".to_owned())?;
        connection::parse(&self.connection, &text)?;
        Ok(text)
    }
}

/// A sign-in invite the person chose: one strict code, never a device
/// invite, whose Headscale enrolment belongs to the embedded route.
fn read_sign_in_invite(path: &Path) -> Result<String, String> {
    let source = fs::metadata(path).map_err(|_| "The sign-in invite could not be opened.")?;
    if !source.is_file() {
        return Err("Choose a sign-in invite file.".into());
    }
    let mut data = Vec::new();
    fs::File::open(path)
        .and_then(|file| {
            file.take(MAX_SIGN_IN_INVITE_BYTES + 1)
                .read_to_end(&mut data)
        })
        .map_err(|_| "The sign-in invite could not be opened.".to_owned())?;
    let text = std::str::from_utf8(&data).map(str::trim).unwrap_or("");
    if data.len() as u64 <= MAX_SIGN_IN_INVITE_BYTES && crate::pairing::is_sign_in_invite(text) {
        return Ok(text.to_owned());
    }
    if crate::enrolment::read_device_invite(path).is_ok() {
        return Err("This is a device invite, for embedded Headscale. Choose Import device invite to use it.".into());
    }
    Err("This file is not a valid Subspace sign-in invite.".into())
}
