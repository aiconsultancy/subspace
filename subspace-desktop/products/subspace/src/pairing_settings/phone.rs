//! The lifecycle of Pair a phone or tablet, without GPUI.
//!
//! Each opening of the screen is an attempt. Work for an earlier attempt,
//! such as an invite that arrives after the screen closed, is recognised by
//! its attempt number and never shown; an invite it created is handed back
//! for cancelling.
use subspace_api_client::{
    pairing::{Invite, InviteRecord},
    pairing_link::{LinkParts, PairingLink},
};
use subspace_framework::core::Secret;
use url::Url;
use uuid::Uuid;

/// How often a shown invite's status is read, in countdown ticks.
pub(super) const STATUS_EVERY_TICKS: u64 = 3;

pub(super) enum State {
    Closed,
    Creating,
    Showing(Shown),
    Expired,
    Paired { label: Option<String> },
    Failed(Failure),
}

/// An issued invite and its pairing link. The link holds the invite and any
/// Headscale key, so it stays a [`Secret`].
pub(super) struct Shown {
    pub(super) id: Uuid,
    pub(super) link: Secret,
    pub(super) expires_at: u64,
    pub(super) sign_in_only: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Failure {
    /// The profile's private API certificate cannot be pinned.
    PrivateRoot,
    /// The API did not issue a usable invite.
    Issue,
    /// The invite was revoked or is unknown to the API.
    Gone,
}

impl Failure {
    pub(super) fn message(self) -> &'static str {
        match self {
            Self::PrivateRoot => {
                "Could not read the private API certificate in this device's network profile."
            }
            Self::Issue => {
                "Could not create a pairing invite. Check your connection and try again."
            }
            Self::Gone => "This invite can no longer be used. Create a new invite.",
        }
    }
}

/// What the API reports for a shown invite.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Status {
    Pending,
    Redeemed { label: Option<String> },
    Gone,
}

impl Status {
    pub(super) fn from_record(record: InviteRecord) -> Self {
        match (
            record.redeemed_device,
            record.redeemed_at,
            record.revoked_at,
        ) {
            (Some(device), _, _) => Self::Redeemed {
                label: device.label,
            },
            (None, Some(_), _) => Self::Redeemed { label: None },
            (None, None, Some(_)) => Self::Gone,
            (None, None, None) => Self::Pending,
        }
    }
}

pub(super) struct PhonePairing {
    state: State,
    attempt: u64,
}

impl Default for PhonePairing {
    fn default() -> Self {
        Self {
            state: State::Closed,
            attempt: 0,
        }
    }
}

impl PhonePairing {
    pub(super) fn state(&self) -> &State {
        &self.state
    }

    /// Starts a new invite unless one is being created or shown. Returns the
    /// attempt that its results must name.
    pub(super) fn open(&mut self) -> Option<u64> {
        if matches!(self.state, State::Creating | State::Showing(_)) {
            return None;
        }
        self.attempt += 1;
        self.state = State::Creating;
        Some(self.attempt)
    }

    /// Shows an issued invite or its failure. An invite for an attempt that
    /// is no longer current is returned so that it can be cancelled.
    pub(super) fn created(&mut self, attempt: u64, result: Result<Shown, Failure>) -> Option<Uuid> {
        if attempt != self.attempt || !matches!(self.state, State::Creating) {
            return result.ok().map(|shown| shown.id);
        }
        self.state = match result {
            Ok(shown) => State::Showing(shown),
            Err(failure) => State::Failed(failure),
        };
        None
    }

    /// Whether `attempt` is still creating or showing its invite.
    pub(super) fn is_live(&self, attempt: u64) -> bool {
        attempt == self.attempt && matches!(self.state, State::Creating | State::Showing(_))
    }

    /// The invite whose status is due, when `attempt` is showing one.
    pub(super) fn shown_invite(&self, attempt: u64) -> Option<Uuid> {
        match &self.state {
            State::Showing(shown) if attempt == self.attempt => Some(shown.id),
            _ => None,
        }
    }

    pub(super) fn tick(&mut self, now: u64) {
        if matches!(&self.state, State::Showing(shown) if shown.expires_at <= now) {
            self.state = State::Expired;
        }
    }

    /// Applies the API's status of invite `id`, if it is still shown.
    pub(super) fn status(&mut self, id: Uuid, status: Status) {
        if !matches!(&self.state, State::Showing(shown) if shown.id == id) {
            return;
        }
        match status {
            Status::Pending => {}
            Status::Redeemed { label } => self.state = State::Paired { label },
            Status::Gone => self.state = State::Failed(Failure::Gone),
        }
    }

    /// Closes the screen. Returns the shown invite, which is still unused as
    /// far as this device knows, for cancelling.
    pub(super) fn close(&mut self) -> Option<Uuid> {
        self.attempt += 1;
        match std::mem::replace(&mut self.state, State::Closed) {
            State::Showing(shown) => Some(shown.id),
            _ => None,
        }
    }

    pub(super) fn remaining_seconds(&self, now: u64) -> Option<u64> {
        match &self.state {
            State::Showing(shown) => Some(shown.expires_at.saturating_sub(now)),
            _ => None,
        }
    }

    pub(super) fn link(&self) -> Option<&Secret> {
        match &self.state {
            State::Showing(shown) => Some(&shown.link),
            _ => None,
        }
    }
}

/// Builds the shown invite and its `subspace://pair#…` link. A managed
/// invite carries its Headscale coordinator and key; a sign-in invite carries
/// neither, even if the API returned a grant.
pub(super) fn shown(
    invite: &Invite,
    api: &Url,
    managed: bool,
    ca_fingerprint: Option<&str>,
) -> Result<Shown, Failure> {
    let id = invite.invite_id.ok_or(Failure::Issue)?;
    let grant = invite.network().filter(|_| managed);
    if managed && grant.is_none() {
        return Err(Failure::Issue);
    }
    let control = grant
        .map(|grant| Url::parse(grant.coordinator()))
        .transpose()
        .map_err(|_| Failure::Issue)?;
    let expires_at = u64::try_from(invite.expires_at().timestamp()).map_err(|_| Failure::Issue)?;
    let link = PairingLink::new(LinkParts {
        api,
        invite: invite.code().expose(),
        expires_at,
        control: control.as_ref(),
        key: grant.map(|grant| grant.key().expose()),
        ca_fingerprint,
    })
    .map_err(|_| Failure::Issue)?;
    Ok(Shown {
        id,
        link: link.encode(),
        expires_at,
        sign_in_only: !managed,
    })
}

pub(super) fn countdown(seconds: u64) -> String {
    format!("Expires in {}:{:02}", seconds / 60, seconds % 60)
}

pub(super) fn unix_now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests;
