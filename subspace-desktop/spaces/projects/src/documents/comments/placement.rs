//! Where each thread belongs in the latest text, and so the order they show in:
//! passages by their place, then those that are gone, then comments on the
//! whole document.

use std::ops::Range;

use subspace_api_client::documents::{DocumentPassage, DocumentThread};

/// A thread as it is placed, by its position among the discussion's threads.
pub(super) struct Placed {
    pub(super) thread: usize,
    pub(super) quote: Option<Quote>,
}

pub(super) struct Quote {
    /// As a person reads it, without its markup.
    pub(super) words: String,
    pub(super) revision: u32,
    /// Its place in the text, or `None` when its words are gone.
    pub(super) range: Option<Range<usize>>,
}

impl Quote {
    pub(super) fn new(passage: &DocumentPassage, revision: u32, text: &str) -> Self {
        Self {
            words: passage.words(),
            revision: passage.revision_number,
            range: passage.locate_in_revision(revision, text),
        }
    }
}

/// Worked out once for each change of the threads or the text, not with every
/// frame: a document can be 200,000 characters long.
#[derive(Default)]
pub(super) struct Placement {
    made_from: Option<(u32, u64)>,
    pub(super) threads: Vec<Placed>,
    /// What the new comment is about.
    pub(super) new: Option<Quote>,
}

impl Placement {
    /// Places the threads and the passage of the `new` comment in the `text` of
    /// a revision, unless it has. `changes` counts what changed them.
    pub(super) fn follow(
        &mut self,
        (revision, text): (u32, &str),
        (changes, threads): (u64, &[DocumentThread]),
        new: Option<&DocumentPassage>,
    ) {
        let made_from = Some((revision, changes));
        if self.made_from == made_from {
            return;
        }
        self.made_from = made_from;
        self.new = new.map(|passage| Quote::new(passage, revision, text));
        self.threads = threads
            .iter()
            .enumerate()
            .map(|(thread, placed)| Placed {
                thread,
                quote: placed
                    .root
                    .passage
                    .as_ref()
                    .map(|passage| Quote::new(passage, revision, text)),
            })
            .collect();
        // The threads come oldest first, and stay so where this ties.
        self.threads.sort_by_key(|placed| match &placed.quote {
            Some(quote) => match &quote.range {
                Some(range) => (0, range.start, range.end),
                None => (1, 0, 0),
            },
            None => (2, 0, 0),
        });
    }

    pub(super) fn quote_of(&self, thread: usize) -> Option<&Quote> {
        let placed = self.threads.iter().find(|placed| placed.thread == thread)?;
        placed.quote.as_ref()
    }
}

/// Whether a thread still asks something of a reader, and so has its mark.
pub(super) fn is_open(thread: &DocumentThread) -> bool {
    !thread.root.resolved
        && thread
            .comments()
            .any(|comment| comment.deleted_at.is_none())
}
