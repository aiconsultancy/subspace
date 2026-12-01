//! When a `GpuView` asks its render thread for a frame: only on demand.

use std::time::{Duration, Instant};

/// How much of a `GpuView` can be seen when it paints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Visibility {
    /// On screen in a visible window.
    Shown,
    /// Laid out, but the window is occluded, minimised or on a sleeping
    /// display: a changed scene still renders once, animation waits.
    Occluded,
    /// Scrolled out or clipped away, or no larger than a pixel: nothing
    /// renders until it is shown again.
    Clipped,
}

/// The frame demand of one view. A frame is requested when the scene or
/// size changed (`dirty`) or, while shown, when the last frame said it
/// animates; never while a frame is in flight.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Schedule {
    dirty: bool,
    animating: bool,
    in_flight: bool,
}

impl Default for Schedule {
    /// A new view needs its first frame.
    fn default() -> Self {
        Self {
            dirty: true,
            animating: false,
            in_flight: false,
        }
    }
}

impl Schedule {
    /// The scene or the size changed.
    pub(crate) fn invalidate(&mut self) {
        self.dirty = true;
    }

    /// At paint: whether to request a frame now. A requested frame is in
    /// flight until [`Schedule::finished`].
    pub(crate) fn take(&mut self, visibility: Visibility) -> bool {
        let wanted = match visibility {
            Visibility::Shown => self.dirty || self.animating,
            Visibility::Occluded => self.dirty,
            Visibility::Clipped => false,
        };
        if self.in_flight || !wanted {
            return false;
        }
        self.in_flight = true;
        self.dirty = false;
        true
    }

    /// The requested frame arrived; `animating` is what its renderer said.
    pub(crate) fn finished(&mut self, animating: bool) {
        self.in_flight = false;
        self.animating = animating;
    }

    /// The render thread stopped: nothing is in flight or animating.
    pub(crate) fn stop(&mut self) {
        self.in_flight = false;
        self.animating = false;
    }

    pub(crate) fn is_animating(&self) -> bool {
        self.animating
    }

    #[cfg(test)]
    pub(crate) fn is_in_flight(&self) -> bool {
        self.in_flight
    }
}

/// Frames rendered in the current second, summarised for the log once the
/// second is over. Nothing renders while idle, so nothing is logged then.
#[derive(Debug, Default)]
pub(crate) struct Activity {
    started: Option<Instant>,
    frames: u32,
    total: Duration,
    longest: Duration,
}

/// How often activity is summarised.
const ACTIVITY_WINDOW: Duration = Duration::from_secs(1);

impl Activity {
    /// Counts a frame that took `elapsed`; at the end of a window, the line
    /// to log.
    pub(crate) fn record(&mut self, elapsed: Duration, now: Instant) -> Option<String> {
        let started = *self.started.get_or_insert(now);
        self.frames += 1;
        self.total += elapsed;
        self.longest = self.longest.max(elapsed);
        if now.duration_since(started) < ACTIVITY_WINDOW {
            return None;
        }
        let line = format!(
            "{} frames in {:.1} s, mean {:.2} ms, longest {:.2} ms",
            self.frames,
            now.duration_since(started).as_secs_f64(),
            self.total.as_secs_f64() * 1000. / f64::from(self.frames),
            self.longest.as_secs_f64() * 1000.,
        );
        *self = Self::default();
        Some(line)
    }
}

/// The buffers the compositor cannot be reading: not the newest published
/// one and not either of the last two painted. Every eligible slot is
/// yielded, in ring order.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn free_slots(
    slots: usize,
    published: Option<usize>,
    painted: [Option<usize>; 2],
) -> impl Iterator<Item = usize> {
    (0..slots).filter(move |slot| published != Some(*slot) && !painted.contains(&Some(*slot)))
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::{Activity, Schedule, Visibility, free_slots};

    #[test]
    fn activity_is_summarised_once_a_second() {
        let start = Instant::now();
        let mut activity = Activity::default();
        let frame = Duration::from_millis(2);
        assert_eq!(activity.record(frame, start), None);
        assert_eq!(
            activity.record(frame * 2, start + Duration::from_millis(500)),
            None
        );
        let line = activity.record(frame, start + Duration::from_millis(1000));
        assert_eq!(
            line.as_deref(),
            Some("3 frames in 1.0 s, mean 2.67 ms, longest 4.00 ms")
        );
        assert_eq!(activity.record(frame, start + Duration::from_secs(5)), None);
    }

    #[test]
    fn a_new_view_renders_once_then_stays_idle() {
        let mut schedule = Schedule::default();
        assert!(schedule.take(Visibility::Shown));
        schedule.finished(false);
        for _ in 0..100 {
            assert!(!schedule.take(Visibility::Shown));
        }
    }

    #[test]
    fn a_frame_in_flight_blocks_the_next_request() {
        let mut schedule = Schedule::default();
        assert!(schedule.take(Visibility::Shown));
        schedule.invalidate();
        assert!(!schedule.take(Visibility::Shown));
        schedule.finished(false);
        assert!(schedule.take(Visibility::Shown));
    }

    #[test]
    fn animation_requests_a_frame_per_paint_only_while_shown() {
        let mut schedule = Schedule::default();
        assert!(schedule.take(Visibility::Shown));
        schedule.finished(true);
        assert!(schedule.take(Visibility::Shown));
        schedule.finished(true);
        assert!(!schedule.take(Visibility::Occluded));
        assert!(!schedule.take(Visibility::Clipped));
        assert!(schedule.is_animating());
        assert!(schedule.take(Visibility::Shown));
        schedule.finished(false);
        assert!(!schedule.take(Visibility::Shown));
    }

    #[test]
    fn a_clipped_view_keeps_its_change_until_shown() {
        let mut schedule = Schedule::default();
        assert!(!schedule.take(Visibility::Clipped));
        assert!(!schedule.is_in_flight());
        assert!(schedule.take(Visibility::Shown));
    }

    #[test]
    fn an_occluded_window_renders_a_changed_scene_once() {
        let mut schedule = Schedule::default();
        assert!(schedule.take(Visibility::Occluded));
        schedule.finished(true);
        assert!(!schedule.take(Visibility::Occluded));
        schedule.invalidate();
        assert!(schedule.take(Visibility::Occluded));
    }

    #[test]
    fn stopping_clears_flight_and_animation() {
        let mut schedule = Schedule::default();
        assert!(schedule.take(Visibility::Shown));
        schedule.stop();
        assert!(!schedule.is_in_flight());
        assert!(!schedule.take(Visibility::Shown));
    }

    #[test]
    fn free_slots_yield_every_buffer_the_compositor_cannot_read() {
        assert_eq!(
            free_slots(3, None, [None, None]).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        assert_eq!(
            free_slots(3, Some(0), [None, None]).collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(
            free_slots(3, Some(1), [Some(0), None]).collect::<Vec<_>>(),
            vec![2]
        );
        assert!(free_slots(3, Some(2), [Some(1), Some(0)]).next().is_none());
        assert_eq!(
            free_slots(3, Some(2), [Some(2), Some(1)]).collect::<Vec<_>>(),
            vec![0]
        );
    }
}
