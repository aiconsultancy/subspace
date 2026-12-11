//! How a dropped update stream waits before it connects again. Pure, so
//! tests can drive it with their own randomness.
use std::time::Duration;

const MIN_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
/// Doublings before the delay reaches `MAX_BACKOFF` (1 s × 2⁵ > 30 s).
const DOUBLINGS: u32 = 5;
/// At most this share of the delay varies at random.
const JITTER: f64 = 0.25;

/// A connection live this long resets the backoff; one that drops sooner
/// keeps backing off, so a flapping stream is not reopened every second.
pub(crate) const STABLE: Duration = if cfg!(test) {
    Duration::from_secs(2)
} else {
    Duration::from_secs(60)
};

/// Exponential backoff from 1 s to 30 s, with bounded jitter on every attempt.
#[derive(Debug, Default)]
pub(crate) struct Backoff {
    failures: u32,
}

impl Backoff {
    pub(crate) fn reset(&mut self) {
        self.failures = 0;
    }

    /// The next delay; `fraction` in `0.0..=1.0` picks the jitter.
    pub(crate) fn next(&mut self, fraction: f64) -> Duration {
        let ceiling = MIN_BACKOFF
            .saturating_mul(1 << self.failures.min(DOUBLINGS))
            .min(MAX_BACKOFF);
        self.failures = self.failures.saturating_add(1);
        let jitter = fraction.clamp(0.0, 1.0) * JITTER;
        // Add the first jitter above the minimum. Later delays have room below.
        let factor = if ceiling == MIN_BACKOFF {
            1.0 + jitter
        } else {
            1.0 - jitter
        };
        ceiling.mul_f64(factor)
    }
}

#[cfg(test)]
mod tests {
    use super::{Backoff, Duration};

    #[test]
    fn backoff_doubles_to_thirty_seconds_with_bounded_jitter() {
        let mut backoff = Backoff::default();
        let delays: Vec<_> = (0..7).map(|_| backoff.next(0.)).collect();
        assert_eq!(
            delays.iter().map(Duration::as_secs).collect::<Vec<_>>(),
            [1, 2, 4, 8, 16, 30, 30]
        );
        backoff.reset();
        assert_eq!(backoff.next(1.), Duration::from_millis(1250));
        assert_eq!(backoff.next(1.), Duration::from_millis(1500));
    }
}
