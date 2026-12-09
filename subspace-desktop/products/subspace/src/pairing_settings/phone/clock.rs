//! When an invite's countdown ends, on two clocks. The monotonic clock is
//! immune to the wall clock being set, but stops while the Mac sleeps; the
//! wall clock keeps running through sleep. An invite expires at whichever
//! deadline comes first.
use std::time::{Duration, Instant, SystemTime};

use super::LIFETIME;

/// How long past the time left the API reported an invite is still worth
/// cancelling. It is measured on the monotonic clock alone, like the rest of
/// the cancel budget, so it allows for API clock skew without reading the wall
/// clock.
const CANCEL_MARGIN: Duration = Duration::from_secs(600);
/// The longest an invite is worth cancelling after it was issued, however
/// much time the API's response claimed, such as without a `Date` header.
pub(in crate::pairing_settings) const MAX_CANCEL_BUDGET: Duration = Duration::from_secs(900);

/// Until when cancelling an invite received at `received`, with
/// `time_left` by the API's clock, is worth retrying: that plus a margin,
/// at most 15 minutes. Only the monotonic clock measures it: setting the
/// wall clock forward cannot shorten it, and sleep, which pauses the
/// monotonic clock, only lengthens it.
pub(in crate::pairing_settings) fn cancel_until(received: Instant, time_left: Duration) -> Instant {
    received + (time_left + CANCEL_MARGIN).min(MAX_CANCEL_BUDGET)
}

/// One reading of both clocks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::pairing_settings) struct Moment {
    pub(in crate::pairing_settings) instant: Instant,
    pub(in crate::pairing_settings) wall: SystemTime,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::pairing_settings) struct Deadline {
    instant: Instant,
    wall: SystemTime,
}

impl Deadline {
    /// The end of an invite that the API gave `time_left` when it was
    /// received at `received`, never later than the invite's lifetime. The
    /// API's own clock decides the time left, so a wrong wall clock here
    /// cannot lengthen or shorten it.
    pub(in crate::pairing_settings) fn after(received: Moment, time_left: Duration) -> Self {
        let left = time_left.min(LIFETIME);
        Self {
            instant: received.instant + left,
            wall: received.wall + left,
        }
    }

    /// The time left by whichever clock says less.
    pub(in crate::pairing_settings) fn remaining(&self, now: Moment) -> Duration {
        let monotonic = self.instant.saturating_duration_since(now.instant);
        let wall = self.wall.duration_since(now.wall).unwrap_or_default();
        monotonic.min(wall)
    }

    pub(in crate::pairing_settings) fn has_passed(&self, now: Moment) -> bool {
        self.remaining(now).is_zero()
    }
}

#[cfg(test)]
mod tests {
    use super::{Deadline, LIFETIME, MAX_CANCEL_BUDGET, Moment, cancel_until};
    use std::time::{Duration, Instant, SystemTime};

    fn moment() -> Moment {
        Moment {
            instant: Instant::now(),
            wall: SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000),
        }
    }

    #[test]
    fn the_deadline_follows_the_api_but_never_exceeds_five_minutes() {
        let received = moment();
        let left = Duration::from_secs(120);
        assert_eq!(Deadline::after(received, left).remaining(received), left);
        let long = Deadline::after(received, Duration::from_secs(86_400));
        assert_eq!(long.remaining(received), LIFETIME);
        assert!(Deadline::after(received, Duration::ZERO).has_passed(received));
    }

    #[test]
    fn cancelling_is_worth_retrying_ten_minutes_past_the_api_expiry_at_most_fifteen() {
        let received = Instant::now();
        let minute = Duration::from_secs(60);
        assert_eq!(cancel_until(received, 2 * minute), received + 12 * minute);
        assert_eq!(
            cancel_until(received, 5 * minute),
            received + MAX_CANCEL_BUDGET
        );
        for claimed in [Duration::from_secs(86_400), Duration::MAX / 2] {
            assert_eq!(
                cancel_until(received, claimed),
                received + MAX_CANCEL_BUDGET,
                "an inflated time left never stretches it"
            );
        }
    }

    #[test]
    fn sleep_that_stops_the_monotonic_clock_still_expires_the_invite() {
        let received = moment();
        let deadline = Deadline::after(received, LIFETIME);
        let woken = Moment {
            instant: received.instant + Duration::from_secs(10),
            wall: received.wall + Duration::from_secs(3_600),
        };
        assert!(deadline.has_passed(woken));
    }

    #[test]
    fn a_wall_clock_set_back_cannot_lengthen_the_invite() {
        let received = moment();
        let deadline = Deadline::after(received, LIFETIME);
        let later = Moment {
            instant: received.instant + LIFETIME,
            wall: received.wall - Duration::from_secs(3_600),
        };
        assert!(deadline.has_passed(later));
        let halfway = Moment {
            instant: received.instant + Duration::from_secs(100),
            wall: received.wall + Duration::from_secs(100),
        };
        assert_eq!(deadline.remaining(halfway), Duration::from_secs(200));
    }
}
