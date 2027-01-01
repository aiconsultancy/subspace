//! Where a reader of a stream is. The next stream goes on from there, and
//! then there is nothing to read again.
use std::{
    collections::BTreeSet,
    time::{Duration, SystemTime},
};

use super::EventStream;

/// How old the last read of everything gets before the next stream reads it
/// again. Names, workflow states, new people and uploads send no event.
const FULL_READ: Duration = Duration::from_secs(900);

#[derive(Default)]
pub(crate) struct Position {
    /// The ID of the last event taken in. An older API gives none.
    last: Option<String>,
    /// One from before anything was read of a project that is chosen now.
    earlier: Option<String>,
    /// The projects that `last` holds for.
    projects: BTreeSet<String>,
    /// When everything was last read, by a clock that goes on while the
    /// computer sleeps, and how many reads had failed until then.
    read: Option<(SystemTime, u64)>,
}

impl Position {
    /// What the stream of `projects` should go on from. For a project that is
    /// new to it the events come from `earlier`, and `last` only says which
    /// access the reader knows.
    pub(crate) fn after(&self, projects: &BTreeSet<String>) -> Option<String> {
        let last = self.last.as_deref()?;
        if projects.is_subset(&self.projects) {
            return Some(last.to_owned());
        }
        let earlier = self.earlier.as_deref().unwrap_or_default();
        Some(format!("{earlier},{last}"))
    }

    /// The stream of `projects` is ready. Returns whether to read everything
    /// again, as something may have been missed, a read has failed or the last
    /// full read is old.
    pub(crate) fn open(&mut self, projects: &BTreeSet<String>, stream: &EventStream) -> bool {
        let id = stream.position.clone();
        self.take(projects, id, stream.resumed, stream.features.reads())
    }

    fn take(
        &mut self,
        projects: &BTreeSet<String>,
        id: Option<String>,
        resumed: bool,
        (now, failures): (SystemTime, u64),
    ) -> bool {
        let held = self.read.is_some_and(|(at, before)| {
            failures == before && now.duration_since(at).is_ok_and(|age| age < FULL_READ)
        });
        if !resumed {
            self.earlier.clone_from(&id);
        } else if projects.is_subset(&self.projects) {
            self.earlier = self.last.take();
        }
        self.last = id;
        self.projects.clone_from(projects);
        let all = !(resumed && held);
        if all {
            self.read = Some((now, failures));
        }
        all
    }

    /// The last event of `stream` was taken in.
    pub(crate) fn advance(&mut self, stream: &EventStream) {
        self.last.clone_from(&stream.position);
    }

    /// The same for a change of access, after which everything is read.
    pub(crate) fn restart(&mut self, stream: &EventStream) {
        self.advance(stream);
        self.earlier.clone_from(&self.last);
    }
}

#[cfg(test)]
mod tests {
    use super::{BTreeSet, Duration, Position, SystemTime};

    /// Opens the stream of `projects` at `id`, `minutes` after the first one
    /// and `failures` failed reads later.
    fn open(
        position: &mut Position,
        projects: &[&str],
        (id, resumed): (&str, bool),
        (minutes, failures): (u64, u64),
    ) -> bool {
        let projects: BTreeSet<_> = projects.iter().map(|key| (*key).to_owned()).collect();
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(minutes * 60);
        position.take(&projects, Some(id.to_owned()), resumed, (now, failures))
    }

    #[test]
    fn an_hour_of_streams_reads_everything_three_times_more() {
        let mut position = Position::default();
        assert!(open(&mut position, &["A"], ("a", false), (0, 0)));
        // The API ends each stream after three minutes.
        let full = (1..20).filter(|stream| {
            let minutes = stream * 3;
            open(&mut position, &["A"], ("a", true), (minutes, 0))
        });
        assert_eq!(
            full.map(|stream| stream * 3).collect::<Vec<_>>(),
            [15, 30, 45]
        );
    }

    #[test]
    fn a_failed_read_a_gap_and_a_clock_set_back_read_everything() {
        let mut position = Position::default();
        open(&mut position, &["A"], ("a", false), (10, 0));
        assert!(!open(&mut position, &["A"], ("a", true), (13, 0)));
        assert!(open(&mut position, &["A"], ("a", true), (13, 1)));
        assert!(!open(&mut position, &["A"], ("a", true), (13, 1)));
        assert!(open(&mut position, &["A"], ("b", false), (13, 1)));
        assert!(open(&mut position, &["A"], ("b", true), (5, 1)));
    }

    #[test]
    fn the_position_for_an_added_project_is_never_after_the_last() {
        let after = |position: &Position, keys: &[&str]| {
            let keys = keys.iter().map(|key| (*key).to_owned()).collect();
            position.after(&keys).unwrap()
        };
        let mut position = Position::default();
        assert_eq!(position.after(&BTreeSet::new()), None);
        open(&mut position, &["A"], ("a.1", false), (0, 0));
        position.last = Some("a.4".into());
        assert_eq!(after(&position, &["A"]), "a.4");
        assert_eq!(after(&position, &[]), "a.4");
        assert_eq!(after(&position, &["A", "B"]), "a.1,a.4");
        // The API begins again at the first of the two.
        open(&mut position, &["A", "B"], ("a.1", true), (0, 0));
        assert_eq!(after(&position, &["A", "B", "C"]), "a.1,a.1");
        position.last = Some("a.6".into());
        open(&mut position, &["B"], ("a.7", true), (0, 0));
        assert_eq!(after(&position, &["A"]), "a.6,a.7");
    }
}
