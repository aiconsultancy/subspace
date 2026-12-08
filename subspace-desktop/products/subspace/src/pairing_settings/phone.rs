//! The lifecycle of Pair a phone or tablet, without GPUI.
//!
//! At most one attempt exists. Each opening of the screen is a new attempt,
//! bound to the account that opened it. Its invite request waits for any
//! other self-invite request of that account in flight ([`gate`]). An
//! invite that arrives for an attempt that has ended, or that cannot be
//! shown, is handed back for cancelling, and so is any invite the API has
//! not yet said is unusable when the screen closes.
use std::time::Duration;

use subspace_api_client::pairing::InviteRecord;
use subspace_framework::core::Secret;
use uuid::Uuid;

mod clock;
mod gate;
mod link;

pub(in crate::pairing_settings) use clock::{Deadline, Moment};
use gate::{Gate, Request};
pub(in crate::pairing_settings) use link::{issued, pairing_root};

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
    /// The last status read failed, so whether the invite was used is unknown.
    Unconfirmed(Uuid),
    /// The countdown ended unused. The invite is kept for cancelling until
    /// the API has said it is unusable: this device's clock does not decide.
    Expired(Option<Uuid>),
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
    pub(super) deadline: Deadline,
    pub(super) sign_in_only: bool,
}

/// A pairing link before it is shown.
pub(super) struct Link {
    pub(super) link: Secret,
    pub(super) sign_in_only: bool,
}

/// What one invite request produced. `invite` names an invite the API
/// created, even when it cannot be shown, and `time_left` is how long the
/// API's clock gave it.
pub(super) struct Issued {
    pub(super) invite: Option<Uuid>,
    pub(super) time_left: Duration,
    pub(super) link: Result<Link, Failure>,
}

impl Issued {
    pub(super) fn failed(failure: Failure) -> Self {
        Self {
            invite: None,
            time_left: Duration::ZERO,
            link: Err(failure),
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

/// What a status read found.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Status {
    /// The API answered: not used yet.
    Pending,
    Redeemed {
        label: Option<String>,
    },
    /// The API answered: revoked, or no such invite.
    Gone,
    /// The read failed, so the API said nothing.
    Unknown,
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
    /// An invite to cancel.
    pub(super) cancel: Option<Uuid>,
    /// A waiting attempt whose request may now be sent.
    pub(super) issue: Option<u64>,
}

#[derive(Default)]
pub(super) struct PhonePairing {
    /// Read it freely; only the methods below change it.
    pub(super) state: State,
    attempt: u64,
    account: Option<u64>,
    gate: Gate,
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
        self.next_phone()
    }

    /// Whether a new self-invite of `account` must wait for a request in
    /// flight.
    pub(super) fn waits(&self, account: Option<u64>) -> bool {
        self.gate.waits(account)
    }

    /// Admits a self-invite request other than a phone's, unless `account`
    /// has one in flight. Returns its ticket.
    pub(super) fn begin_other(&mut self, account: Option<u64>) -> Option<u64> {
        self.gate.ticket(account)
    }

    /// Ends the request with `ticket`. Returns a waiting phone attempt whose
    /// request may now be sent.
    pub(super) fn end_other(&mut self, ticket: u64) -> Option<u64> {
        self.gate.release(Request::Other(ticket));
        self.next_phone()
    }

    /// Admits the waiting attempt's request, when its account has none in
    /// flight.
    fn next_phone(&mut self) -> Option<u64> {
        let request = Request::Phone(self.attempt);
        (matches!(self.state, State::Creating)
            && !self.gate.has(request)
            && self.gate.admit(request, self.account))
        .then_some(self.attempt)
    }

    /// Shows a failure for `account` that happened before any request.
    pub(super) fn fail(&mut self, account: Option<u64>, failure: Failure) {
        if !self.is_under_way() {
            self.attempt += 1;
            self.account = account;
            self.state = State::Failed(failure);
        }
    }

    /// Applies the result of attempt `attempt`'s request, received at
    /// `received`.
    pub(super) fn finished(&mut self, attempt: u64, issued: Issued, received: Moment) -> Finished {
        self.gate.release(Request::Phone(attempt));
        let current = attempt == self.attempt && matches!(self.state, State::Creating);
        let deadline = Deadline::after(received, issued.time_left);
        let mut finished = Finished::default();
        match (current, issued.invite, issued.link) {
            (true, Some(id), Ok(link)) => {
                self.state = State::Showing(Shown {
                    id,
                    link: link.link,
                    deadline,
                    sign_in_only: link.sign_in_only,
                });
            }
            (true, invite, result) => {
                self.state = State::Failed(result.err().unwrap_or(Failure::Issue));
                finished.cancel = invite;
            }
            (false, invite, _) => finished.cancel = invite,
        }
        finished.issue = self.next_phone();
        finished
    }

    /// Whether `attempt`'s countdown, or its last status read, is running.
    pub(super) fn is_counting(&self, attempt: u64) -> bool {
        attempt == self.attempt && matches!(self.state, State::Showing(_) | State::Confirming(_))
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
    pub(super) fn tick(&mut self, now: Moment) -> Option<Uuid> {
        let State::Showing(shown) = &self.state else {
            return None;
        };
        if !shown.deadline.has_passed(now) {
            return None;
        }
        let id = shown.id;
        self.state = State::Confirming(id);
        Some(id)
    }

    /// Applies a status read of invite `id` made while it was shown. A
    /// redemption is final whenever it arrives, even after the deadline;
    /// whether the invite expired unused is for [`Self::confirmed`] to say.
    pub(super) fn status(&mut self, id: Uuid, status: Status) {
        if self.invite() != Some(id) {
            return;
        }
        match (&self.state, status) {
            (State::Showing(_), Status::Gone) => self.state = State::Failed(Failure::Gone),
            (_, Status::Redeemed { label }) => self.state = State::Paired { label },
            (_, Status::Pending | Status::Gone | Status::Unknown) => {}
        }
    }

    /// Applies the last status read of invite `id`, made after its deadline.
    /// A failed read leaves it unconfirmed rather than expired.
    pub(super) fn confirmed(&mut self, id: Uuid, status: Status) {
        if matches!(self.state, State::Confirming(shown) if shown == id) {
            self.state = match status {
                Status::Redeemed { label } => State::Paired { label },
                Status::Pending => State::Expired(Some(id)),
                Status::Gone => State::Expired(None),
                Status::Unknown => State::Unconfirmed(id),
            };
        }
    }

    /// Asks again about an unconfirmed invite. Returns the invite to read.
    pub(super) fn recheck(&mut self) -> Option<Uuid> {
        let State::Unconfirmed(id) = self.state else {
            return None;
        };
        self.state = State::Confirming(id);
        Some(id)
    }

    /// Closes the screen. Returns an invite that the API has not said is
    /// unusable, for cancelling.
    pub(super) fn close(&mut self) -> Option<Uuid> {
        let invite = self.invite();
        self.attempt += 1;
        self.account = None;
        self.state = State::Closed;
        invite
    }

    /// Whole seconds left, rounded up, while an invite is shown.
    pub(super) fn remaining_seconds(&self, now: Moment) -> Option<u64> {
        match &self.state {
            State::Showing(shown) => {
                let left = shown.deadline.remaining(now);
                Some(left.as_secs() + u64::from(left.subsec_nanos() > 0))
            }
            _ => None,
        }
    }

    /// The link, only while the countdown runs by both clocks.
    pub(super) fn link(&self, now: Moment) -> Option<&Secret> {
        match &self.state {
            State::Showing(shown) if !shown.deadline.has_passed(now) => Some(&shown.link),
            _ => None,
        }
    }

    /// Whether an attempt is creating, showing or confirming an invite.
    pub(super) fn is_under_way(&self) -> bool {
        matches!(
            self.state,
            State::Creating | State::Showing(_) | State::Confirming(_) | State::Unconfirmed(_)
        )
    }

    /// The current attempt's invite, from the moment it is shown.
    fn invite(&self) -> Option<Uuid> {
        match &self.state {
            State::Showing(Shown { id, .. })
            | State::Confirming(id)
            | State::Unconfirmed(id)
            | State::Expired(Some(id)) => Some(*id),
            _ => None,
        }
    }
}

pub(super) fn countdown(seconds: u64) -> String {
    format!("Expires in {}:{:02}", seconds / 60, seconds % 60)
}

#[cfg(test)]
mod tests;
