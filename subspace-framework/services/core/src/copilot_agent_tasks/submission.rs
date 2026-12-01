//! One cloud-task attempt: a shared deadline and atomic dispatch admission.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub const SUBMISSION_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Clone, Debug)]
pub struct Submission {
    deadline: Instant,
    stage: Arc<Mutex<Stage>>,
}

#[derive(Clone, Copy, Debug)]
enum Stage {
    Preflight,
    Dispatched,
    VersionRejected(u16),
    Rejected(u16),
    Expired(SubmissionTimeout),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum SubmissionTimeout {
    #[error("The submission expired before task creation dispatch")]
    NotSent,
    #[error("The submission timed out after task creation dispatch began")]
    Unknown,
}

impl Default for Submission {
    fn default() -> Self {
        Self::new(default_deadline())
    }
}

fn default_deadline() -> Instant {
    Instant::now() + SUBMISSION_TIMEOUT
}

impl Submission {
    pub fn new(deadline: Instant) -> Self {
        Self {
            deadline,
            stage: Arc::new(Mutex::new(Stage::Preflight)),
        }
    }

    pub fn deadline(&self) -> Instant {
        self.deadline
    }

    pub fn remaining(&self) -> Result<Duration, SubmissionTimeout> {
        budget(
            self.deadline,
            &mut self.stage.lock().unwrap_or_else(|p| p.into_inner()),
        )
    }

    /// Serialize the last dispatch gate with expiration. Once admitted, a
    /// request may have reached GitHub; expiration must then report unknown.
    /// Explicit API-version rejection may use the gate again, never a blind retry.
    pub fn begin_dispatch(&self) -> Result<Duration, SubmissionTimeout> {
        let mut stage = self.stage.lock().unwrap_or_else(|p| p.into_inner());
        let remaining = budget(self.deadline, &mut stage)?;
        *stage = Stage::Dispatched;
        Ok(remaining)
    }

    pub fn expire(&self) -> SubmissionTimeout {
        expire(&mut self.stage.lock().unwrap_or_else(|p| p.into_inner()))
    }

    /// Whether dispatch began, even if this attempt later expired with an
    /// unknown outcome. `true` is not proof that GitHub created a task.
    // qual:api - App submission controllers consume this state through the facade.
    pub fn was_dispatched(&self) -> bool {
        matches!(
            *self.stage.lock().unwrap_or_else(|p| p.into_inner()),
            Stage::Dispatched
                | Stage::VersionRejected(_)
                | Stage::Rejected(_)
                | Stage::Expired(SubmissionTimeout::Unknown)
        )
    }

    /// The HTTP status that authoritatively rejected task creation, if any.
    // qual:api - The app's queue controller consumes this status through the facade.
    pub fn rejection_status(&self) -> Option<u16> {
        match *self.stage.lock().unwrap_or_else(|p| p.into_inner()) {
            Stage::VersionRejected(status) | Stage::Rejected(status) => Some(status),
            Stage::Preflight | Stage::Dispatched | Stage::Expired(_) => None,
        }
    }

    /// Record a definitive client rejection after the final POST response.
    pub fn reject(&self, status: u16) {
        let mut stage = self.stage.lock().unwrap_or_else(|p| p.into_inner());
        match *stage {
            Stage::Dispatched
            | Stage::VersionRejected(_)
            | Stage::Expired(SubmissionTimeout::Unknown) => {
                *stage = Stage::Rejected(status);
            }
            Stage::Preflight | Stage::Rejected(_) | Stage::Expired(SubmissionTimeout::NotSent) => {}
        }
    }

    /// An explicit version refusal proves the last POST did not create a task.
    /// Keep that evidence until the fallback passes its own dispatch gate.
    pub fn reject_api_version(&self, status: u16) {
        let mut stage = self.stage.lock().unwrap_or_else(|p| p.into_inner());
        match *stage {
            Stage::Dispatched => {
                *stage = Stage::VersionRejected(status);
            }
            Stage::Expired(SubmissionTimeout::Unknown) => *stage = Stage::Rejected(status),
            Stage::Preflight
            | Stage::VersionRejected(_)
            | Stage::Rejected(_)
            | Stage::Expired(SubmissionTimeout::NotSent) => {}
        }
    }
}

fn budget(deadline: Instant, stage: &mut Stage) -> Result<Duration, SubmissionTimeout> {
    match stage {
        Stage::Expired(outcome) => return Err(*outcome),
        Stage::Rejected(_) => return Err(SubmissionTimeout::NotSent),
        Stage::Preflight | Stage::Dispatched | Stage::VersionRejected(_) => {}
    }
    deadline
        .checked_duration_since(Instant::now())
        .filter(|remaining| !remaining.is_zero())
        .ok_or_else(|| expire(stage))
}

fn expire(stage: &mut Stage) -> SubmissionTimeout {
    let outcome = match *stage {
        Stage::Preflight => SubmissionTimeout::NotSent,
        Stage::Dispatched => SubmissionTimeout::Unknown,
        Stage::VersionRejected(status) => {
            *stage = Stage::Rejected(status);
            return SubmissionTimeout::NotSent;
        }
        Stage::Rejected(_) => return SubmissionTimeout::NotSent,
        Stage::Expired(outcome) => outcome,
    };
    *stage = Stage::Expired(outcome);
    outcome
}

#[cfg(test)]
mod tests {
    use super::{Submission, SubmissionTimeout};
    use std::time::{Duration, Instant};

    #[test]
    fn expiry_blocks_late_dispatch_and_preserves_an_already_admitted_outcome() {
        let before = Submission::default();
        let copy = before.clone();
        assert!(!copy.was_dispatched());
        assert_eq!(before.expire(), SubmissionTimeout::NotSent);
        assert!(!copy.was_dispatched());
        assert_eq!(copy.begin_dispatch(), Err(SubmissionTimeout::NotSent));
        let after = Submission::default();
        assert!(after.begin_dispatch().is_ok());
        assert!(after.clone().was_dispatched());
        assert_eq!(after.expire(), SubmissionTimeout::Unknown);
        assert!(after.was_dispatched());
        assert_eq!(after.begin_dispatch(), Err(SubmissionTimeout::Unknown));
    }

    #[test]
    fn the_absolute_deadline_also_blocks_dispatch_without_a_ui_timer() {
        let submission = Submission::new(Instant::now() - Duration::from_secs(1));
        assert_eq!(submission.begin_dispatch(), Err(SubmissionTimeout::NotSent));
        assert!(submission.remaining().is_err());
        let fresh = Submission::default();
        assert!(fresh.deadline() > Instant::now());
        assert!(fresh.remaining().is_ok());
    }

    #[test]
    fn a_rejected_task_creation_keeps_its_status_and_cannot_be_dispatched_again() {
        let submission = Submission::default();
        assert!(submission.begin_dispatch().is_ok());
        submission.reject(crate::http::status::UNAUTHORIZED);

        assert_eq!(
            submission.rejection_status(),
            Some(crate::http::status::UNAUTHORIZED)
        );
        assert!(submission.was_dispatched());
        assert_eq!(submission.begin_dispatch(), Err(SubmissionTimeout::NotSent));

        let late_response = Submission::default();
        assert!(late_response.begin_dispatch().is_ok());
        assert_eq!(late_response.expire(), SubmissionTimeout::Unknown);
        late_response.reject(crate::http::status::UNAUTHORIZED);
        assert_eq!(
            late_response.rejection_status(),
            Some(crate::http::status::UNAUTHORIZED)
        );
    }

    #[test]
    fn version_fallback_is_unknown_only_after_its_own_admission() {
        let submission = Submission::default();
        assert!(submission.begin_dispatch().is_ok());
        submission.reject_api_version(400);
        assert_eq!(submission.rejection_status(), Some(400));
        assert!(submission.begin_dispatch().is_ok());
        assert_eq!(submission.rejection_status(), None);
        assert_eq!(submission.expire(), SubmissionTimeout::Unknown);

        let submission = Submission::default();
        assert!(submission.begin_dispatch().is_ok());
        submission.reject_api_version(400);
        assert_eq!(submission.expire(), SubmissionTimeout::NotSent);
        assert_eq!(submission.rejection_status(), Some(400));
        assert_eq!(submission.begin_dispatch(), Err(SubmissionTimeout::NotSent));
    }

    #[test]
    fn late_version_rejection_preserves_evidence_without_renewing_the_deadline() {
        let submission = Submission::default();
        assert!(submission.begin_dispatch().is_ok());
        assert_eq!(submission.expire(), SubmissionTimeout::Unknown);
        submission.reject_api_version(400);
        assert_eq!(submission.rejection_status(), Some(400));
        // Expiration is terminal even when the definitive response arrives late.
        assert_eq!(submission.begin_dispatch(), Err(SubmissionTimeout::NotSent));
    }

    #[test]
    fn version_fallback_uses_the_original_absolute_deadline() {
        let submission = Submission::new(Instant::now() + Duration::from_millis(200));
        assert!(submission.begin_dispatch().is_ok());
        submission.reject_api_version(400);
        std::thread::sleep(Duration::from_millis(220));
        assert_eq!(submission.begin_dispatch(), Err(SubmissionTimeout::NotSent));
        assert_eq!(submission.rejection_status(), Some(400));
    }
}
