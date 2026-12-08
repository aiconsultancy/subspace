//! The lifecycle of Pair a phone or tablet, without GPUI.
//!
//! At most one attempt exists. Each opening of the screen is a new attempt,
//! bound to the account that opened it. Only one invite request is in flight
//! at a time, across attempts: the API revokes a person's earlier pending
//! invites, so a request that commits late would revoke the invite on show.
//! An invite that arrives for an attempt that has ended, or that cannot be
//! shown, is handed back for cancelling.
use std::time::{Duration, Instant};

use subspace_api_client::pairing::InviteRecord;
use subspace_framework::core::Secret;
use uuid::Uuid;

mod link;

pub(in crate::pairing_settings) use link::{deadline, issued, pairing_root};

/// How often a shown invite's status is read.
pub(super) const STATUS_INTERVAL: Duration = Duration::from_secs(3);
/// The invite's lifetime; Desktop never counts down longer than this.
pub(super) const LIFETIME: Duration = Duration::from_secs(300);
const MAX_CANCEL_DELAY: Duration = Duration::from_secs(30);

#[derive(Default)]
pub(super) enum State {
    #[default]
    Closed,
    Creating,
    Showing(Shown),
    /// The countdown ended; one last status read decides Paired or Expired.
    Confirming(Uuid),
    Expired,
    Paired {
        label: Option<String>,
    },
    Failed(Failure),
}

/// An issued invite and its pairing link. The link holds the invite and any
/// Headscale key, so it stays a [`Secret`].
pub(super) struct Shown {
    pub(super) id: Uuid,
    pub(super) link: Secret,
    /// When the countdown ends, on this device's monotonic clock.
    pub(super) deadline: Instant,
    pub(super) sign_in_only: bool,
}

/// What one invite request produced. `invite` names an invite the API
/// created, with the time it stops mattering, even when it cannot be shown.
pub(super) struct Issued {
    pub(super) invite: Option<(Uuid, Instant)>,
    pub(super) shown: Result<Shown, Failure>,
}

impl Issued {
    pub(super) fn failed(failure: Failure) -> Self {
        Self {
            invite: None,
            shown: Err(failure),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Failure {
    /// The API could not be reached or refused the invite.
    Issue,
    /// A managed invite came back without its Headscale key.
    MissingKey,
    /// The invite cannot be written as a pairing link.
    InvalidLink,
    /// The invite was revoked or is unknown to the API.
    Gone,
    /// The profile's private certificates cannot be pinned by one link.
    PrivateRoot(RootProblem),
}

/// Why a profile's private certificates cannot be pinned.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RootProblem {
    /// A certificate cannot be read.
    Unreadable,
    /// The API and IRC have different private roots.
    Differ,
    /// IRC has a private root and the API none.
    IrcOnly,
}

impl Failure {
    pub(super) fn message(self) -> &'static str {
        match self {
            Self::Issue => {
                "Could not create a pairing invite. Check your connection and try again."
            }
            Self::MissingKey => {
                "The API issued an invite without the Headscale key this network needs. Try again."
            }
            Self::InvalidLink => "The API issued an invite that cannot be put in a pairing link.",
            Self::Gone => "This invite can no longer be used. Create a new invite.",
            Self::PrivateRoot(problem) => problem.message(),
        }
    }
}

impl RootProblem {
    fn message(self) -> &'static str {
        match self {
            Self::Unreadable => {
                "Could not read a private certificate in this device's network profile."
            }
            Self::Differ => {
                "This network uses different private certificates for the API and IRC. A pairing link can pin only one."
            }
            Self::IrcOnly => {
                "This network has a private certificate for IRC but not for the API. A pairing link pins one certificate for both."
            }
        }
    }
}

/// What the API reports for a shown invite. A failed read is `Pending`.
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

/// The outcome of one cancellation request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Cancelled {
    /// The invite is cancelled, used, expired or not this account's.
    Settled,
    /// The API could not be reached or failed; try again.
    Retry,
    /// Retrying cannot help, such as after the account changed.
    Abandon,
}

/// The wait before retry `tries` (from 1) of a cancellation: doubling from
/// one second, at most 30.
pub(super) fn retry_delay(tries: u32) -> Duration {
    Duration::from_secs(2u64.saturating_pow(tries.saturating_sub(1))).min(MAX_CANCEL_DELAY)
}

/// What to do once an invite request has finished.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Finished {
    /// An invite to cancel, with the time it expires.
    pub(super) cancel: Option<(Uuid, Instant)>,
    /// A waiting attempt whose request may now be sent.
    pub(super) issue: Option<u64>,
}

#[derive(Default)]
pub(super) struct PhonePairing {
    /// Read it freely; only the methods below change it.
    pub(super) state: State,
    attempt: u64,
    account: Option<u64>,
    /// The attempt whose invite request is in flight.
    issuing: Option<u64>,
}

impl PhonePairing {
    /// Whether the current attempt was opened by `account`.
    pub(super) fn belongs_to(&self, account: Option<u64>) -> bool {
        self.account == account
    }

    /// Starts an attempt for `account` unless one is under way. Returns the
    /// attempt when its request may be sent now; while an earlier request
    /// is in flight, the attempt waits for [`Self::finished`].
    pub(super) fn open(&mut self, account: Option<u64>) -> Option<u64> {
        if self.is_under_way() {
            return None;
        }
        self.attempt += 1;
        self.account = account;
        self.state = State::Creating;
        if self.issuing.is_some() {
            return None;
        }
        self.issuing = Some(self.attempt);
        Some(self.attempt)
    }

    /// Shows a failure for `account` that happened before any request.
    pub(super) fn fail(&mut self, account: Option<u64>, failure: Failure) {
        if !self.is_under_way() {
            self.attempt += 1;
            self.account = account;
            self.state = State::Failed(failure);
        }
    }

    /// Applies the result of attempt `attempt`'s request.
    pub(super) fn finished(&mut self, attempt: u64, issued: Issued) -> Finished {
        if self.issuing == Some(attempt) {
            self.issuing = None;
        }
        let current = attempt == self.attempt && matches!(self.state, State::Creating);
        let mut finished = Finished::default();
        match (current, issued.shown) {
            (true, Ok(shown)) => self.state = State::Showing(shown),
            (true, Err(failure)) => {
                self.state = State::Failed(failure);
                finished.cancel = issued.invite;
            }
            (false, _) => finished.cancel = issued.invite,
        }
        if matches!(self.state, State::Creating) && self.issuing.is_none() {
            self.issuing = Some(self.attempt);
            finished.issue = Some(self.attempt);
        }
        finished
    }

    /// Whether `attempt` is still creating, showing or confirming its invite.
    pub(super) fn is_live(&self, attempt: u64) -> bool {
        attempt == self.attempt && self.is_under_way()
    }

    /// The invite whose status is due, while `attempt` shows one.
    pub(super) fn shown_invite(&self, attempt: u64) -> Option<Uuid> {
        match &self.state {
            State::Showing(shown) if attempt == self.attempt => Some(shown.id),
            _ => None,
        }
    }

    /// Ends the countdown at its deadline. Returns the invite whose final
    /// status decides between Paired and Expired.
    pub(super) fn tick(&mut self, now: Instant) -> Option<Uuid> {
        let State::Showing(shown) = &self.state else {
            return None;
        };
        if now < shown.deadline {
            return None;
        }
        let id = shown.id;
        self.state = State::Confirming(id);
        Some(id)
    }

    /// Applies a status read of invite `id` made while it was shown. Once the
    /// countdown has ended, only a redemption still counts: whether the
    /// invite expired unused is for [`Self::confirmed`] to say.
    pub(super) fn status(&mut self, id: Uuid, status: Status) {
        match (&self.state, status) {
            (State::Showing(shown), Status::Gone) if shown.id == id => {
                self.state = State::Failed(Failure::Gone);
            }
            (
                State::Showing(Shown { id: shown, .. }) | State::Confirming(shown),
                Status::Redeemed { label },
            ) if *shown == id => {
                self.state = State::Paired { label };
            }
            _ => {}
        }
    }

    /// Applies the last status read of invite `id`, made after its deadline.
    pub(super) fn confirmed(&mut self, id: Uuid, status: Status) {
        if matches!(self.state, State::Confirming(shown) if shown == id) {
            self.state = match status {
                Status::Redeemed { label } => State::Paired { label },
                Status::Pending | Status::Gone => State::Expired,
            };
        }
    }

    /// Closes the screen. Returns an invite that may still be unused, with
    /// the time it expires, for cancelling.
    pub(super) fn close(&mut self) -> Option<(Uuid, Instant)> {
        self.attempt += 1;
        self.account = None;
        match std::mem::take(&mut self.state) {
            State::Showing(shown) => Some((shown.id, shown.deadline)),
            State::Confirming(id) => Some((id, Instant::now())),
            _ => None,
        }
    }

    /// Whole seconds left, rounded up, while an invite is shown.
    pub(super) fn remaining_seconds(&self, now: Instant) -> Option<u64> {
        match &self.state {
            State::Showing(shown) => {
                let left = shown.deadline.saturating_duration_since(now);
                Some(left.as_secs() + u64::from(left.subsec_nanos() > 0))
            }
            _ => None,
        }
    }

    /// The link, only while the countdown runs.
    pub(super) fn link(&self) -> Option<&Secret> {
        match &self.state {
            State::Showing(shown) => Some(&shown.link),
            _ => None,
        }
    }

    /// Whether an attempt is creating, showing or confirming an invite.
    pub(super) fn is_under_way(&self) -> bool {
        matches!(
            self.state,
            State::Creating | State::Showing(_) | State::Confirming(_)
        )
    }
}

pub(super) fn countdown(seconds: u64) -> String {
    format!("Expires in {}:{:02}", seconds / 60, seconds % 60)
}

#[cfg(test)]
mod tests;
