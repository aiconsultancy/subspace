//! Where a reader of a stream is, and whether the next one may go on from
//! there without reading anything.
use std::collections::BTreeSet;

use super::EventStream;

/// Every fifth stream in a row reads everything, which is about every 15
/// minutes. Names, new people and uploads send no event.
const FULL_READ: u8 = 5;

/// For one account and one access: whoever gets another starts a new one.
#[derive(Default)]
pub(crate) struct Position {
    /// The ID of the last event taken in. An older API gives none.
    last: Option<String>,
    /// The projects that it holds for.
    projects: BTreeSet<String>,
    /// How many streams have opened since everything was read.
    streams: u8,
    /// How many reads had failed when the last stream opened.
    failures: u64,
}

impl Position {
    /// What the stream of `projects` should go on from. A change to a project
    /// that is new to it may be missing from what was read, before `last` or
    /// after, so then `last` only says which access is known and nothing is
    /// resumed.
    pub(crate) fn after(&self, projects: &BTreeSet<String>) -> Option<String> {
        let last = self.last.as_deref()?;
        let known = projects.is_subset(&self.projects);
        Some(if known {
            last.into()
        } else {
            format!(",{last}")
        })
    }

    /// The stream of `projects` is ready, and `covers` says whether they are
    /// all that shows. Returns whether to read everything.
    pub(crate) fn open(
        &mut self,
        projects: &BTreeSet<String>,
        stream: &EventStream,
        covers: bool,
    ) -> bool {
        self.projects.clone_from(projects);
        self.advance(stream);
        self.reads_all(stream.resumed && covers, stream.features.failures())
    }

    /// `told` of all that changed, or not.
    fn reads_all(&mut self, told: bool, failures: u64) -> bool {
        let failed = std::mem::replace(&mut self.failures, failures) != failures;
        self.streams += 1;
        let all = !told || failed || self.streams == FULL_READ;
        if all {
            self.streams = 0;
        }
        all
    }

    /// The last event of `stream` was taken in.
    pub(crate) fn advance(&mut self, stream: &EventStream) {
        self.last.clone_from(&stream.position);
    }
}

#[cfg(test)]
mod tests {
    use super::Position;

    #[test]
    fn an_hour_of_streams_reads_everything_three_times_more() {
        let mut position = Position::default();
        assert!(position.reads_all(false, 0));
        // The API ends each stream after three minutes.
        let full = (1..20).filter(|_| position.reads_all(true, 0));
        let minutes: Vec<_> = full.map(|stream| stream * 3).collect();
        assert_eq!(minutes, [15, 30, 45]);
    }

    #[test]
    fn a_gap_and_a_failed_read_read_everything_once_and_start_the_count_again() {
        let mut position = Position::default();
        let mut next = |told, failures| position.reads_all(told, failures);
        assert!(next(false, 2), "the first stream");
        assert_eq!([next(true, 2), next(true, 3)], [false, true]);
        assert_eq!([next(true, 3), next(false, 3)], [false, true]);
        let quiet = [(); 5].map(|()| next(true, 3));
        assert_eq!(quiet, [false, false, false, false, true]);
    }
}
