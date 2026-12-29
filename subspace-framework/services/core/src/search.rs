//! Item search over a dashboard's loaded documents (BM25F). Fields are
//! scored separately and weighted;
//! the last query word matches as a prefix while typing; documents that match
//! more query words rank higher; a numeric query matches document numbers by
//! prefix. No network and no dependency on the UI.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

use unicode_normalization::UnicodeNormalization as _;

#[path = "search/postings.rs"]
mod postings;

use postings::{
    NumberEntry, Posting, TermPostings, apply_coverage_and_numbers, build_numbers, build_postings,
    build_raw_index, extract_id_query, rank_hits,
};

static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);

const K1: f64 = 1.2;
const B: f64 = 0.75;
const FIELD_COUNT: usize = 3;
const IDF_SMOOTHING: f64 = 0.5;
const EXACT_NUMBER_BONUS: f64 = 100.0;
const PREFIX_NUMBER_BONUS: f64 = 10.0;
/// Weights of the `title`, `parent` and `meta` fields, in that order.
const FIELD_WEIGHTS: [f64; FIELD_COUNT] = [1.0, 0.35, 0.5];
const STOP_WORDS: &[&str] = &[
    "a", "an", "and", "the", "of", "to", "in", "for", "with", "on", "or", "by", "is",
];

/// The number of results the palette shows (REQ-05).
pub const MAX_RESULTS: usize = 8;

/// Lower case with accents removed: NFKD, then combining marks dropped.
pub fn fold(text: &str) -> String {
    text.nfkd()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .flat_map(char::to_lowercase)
        .collect()
}

/// Words of `text`: folded, split at anything but letters and digits, stop
/// words removed.
pub fn tokenize(text: &str) -> Vec<String> {
    fold(text)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|token| !token.is_empty() && !STOP_WORDS.contains(token))
        .map(str::to_string)
        .collect()
}

/// One searchable thing. Dashboards map their items to documents.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SearchDoc {
    /// Unique within the index; ties rank by id, numbers compared as numbers.
    pub id: String,
    /// Matched by a numeric query (`1258950`, `#123`), such as a work item ID
    /// or a pull request number.
    pub number: Option<u64>,
    pub title: String,
    /// The parent's title: makes children findable, below the parent itself.
    pub parent: String,
    /// Type, state, people, labels.
    pub meta: String,
}

// qual:allow(dry, boilerplate) reason: "Three small native setters preserve the public SearchDoc builder API; generating them would add a dependency without reducing meaningful complexity."
impl SearchDoc {
    pub fn new(id: impl Into<String>, title: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            title: title.into(),
            ..Self::default()
        }
    }

    pub fn number(mut self, number: u64) -> Self {
        self.number = Some(number);
        self
    }

    pub fn parent(mut self, parent: impl Into<String>) -> Self {
        self.parent = parent.into();
        self
    }

    pub fn meta(mut self, meta: impl Into<String>) -> Self {
        self.meta = meta.into();
        self
    }

    fn fields(&self) -> [&str; 3] {
        [&self.title, &self.parent, &self.meta]
    }
}

/// A match: the document's position in the index and its score.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Hit {
    pub index: usize,
    pub score: f64,
}

/// The index over a fixed set of documents. Build it again when they change.
pub struct SearchIndex {
    revision: u64,
    docs: Vec<SearchDoc>,
    postings: Vec<TermPostings>,
    numbers: Vec<NumberEntry>,
}

impl SearchIndex {
    pub fn new(docs: Vec<SearchDoc>) -> Self {
        let raw = build_raw_index(&docs);
        let postings = build_postings(&raw, docs.len());
        let numbers = build_numbers(&docs);
        Self {
            revision: NEXT_REVISION.fetch_add(1, AtomicOrdering::Relaxed),
            docs,
            postings,
            numbers,
        }
    }

    /// Monotonic identifier for this index instance, used for query memoisation.
    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn docs(&self) -> &[SearchDoc] {
        &self.docs
    }

    pub fn is_empty(&self) -> bool {
        self.docs.is_empty()
    }

    /// A query word stands for itself, or (the last word while typing, or a
    /// word that is no term) for the terms it prefixes.
    fn expand(&self, word: &str, is_last: bool) -> &[TermPostings] {
        let exact = self
            .postings
            .binary_search_by(|entry| entry.term.as_str().cmp(word))
            .ok();
        if let Some(pos) = exact
            && !is_last
        {
            return &self.postings[pos..=pos];
        }
        let start = self
            .postings
            .partition_point(|entry| entry.term.as_str() < word);
        let len = self.postings[start..]
            .iter()
            .take_while(|entry| entry.term.starts_with(word))
            .count();
        if len > 0 {
            return &self.postings[start..start + len];
        }
        match exact {
            Some(pos) => &self.postings[pos..=pos],
            None => &[],
        }
    }

    /// The best `limit` matches for `query`, best first.
    pub fn search(&self, query: &str, limit: usize) -> Vec<Hit> {
        let words = tokenize(query);
        if words.is_empty() {
            return Vec::new();
        }
        let last_is_prefix = !query.ends_with(char::is_whitespace);
        let mut totals = self.accumulate_word_scores(&words, last_is_prefix);
        apply_coverage_and_numbers(
            &mut totals,
            words.len(),
            extract_id_query(query),
            &self.numbers,
        );
        rank_hits(&self.docs, totals, limit)
    }

    fn accumulate_word_scores(
        &self,
        words: &[String],
        last_is_prefix: bool,
    ) -> HashMap<usize, (f64, usize)> {
        let mut totals: HashMap<usize, (f64, usize)> = HashMap::new();
        let mut word_best: HashMap<usize, f64> = HashMap::new();
        for (i, word) in words.iter().enumerate() {
            let slice = self.expand(word, last_is_prefix && i == words.len() - 1);
            word_best.clear();
            for entry in slice {
                for &Posting { doc, score } in &entry.postings {
                    word_best
                        .entry(doc)
                        .and_modify(|best| *best = best.max(score))
                        .or_insert(score);
                }
            }
            for (&doc, &best) in &word_best {
                if best > 0.0 {
                    let slot = totals.entry(doc).or_insert((0.0, 0));
                    slot.0 += best;
                    slot.1 += 1;
                }
            }
        }
        totals
    }
}

/// Compares text with runs of digits as numbers (`localeCompare` with
/// `numeric: true`, without the locale).
pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut a = a.chars().peekable();
    let mut b = b.chars().peekable();
    loop {
        match (a.peek().copied(), b.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(x), Some(y)) if x.is_ascii_digit() && y.is_ascii_digit() => {
                let take = |it: &mut std::iter::Peekable<std::str::Chars<'_>>| {
                    let mut run = String::new();
                    while let Some(c) = it.next_if(char::is_ascii_digit) {
                        run.push(c);
                    }
                    run
                };
                let (x, y) = (take(&mut a), take(&mut b));
                let (xt, yt) = (x.trim_start_matches('0'), y.trim_start_matches('0'));
                let order = xt.len().cmp(&yt.len()).then_with(|| xt.cmp(yt));
                if order != Ordering::Equal {
                    return order;
                }
            }
            (Some(x), Some(y)) => {
                let order = x
                    .to_lowercase()
                    .cmp(y.to_lowercase())
                    .then_with(|| x.cmp(&y));
                if order != Ordering::Equal {
                    return order;
                }
                a.next();
                b.next();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{SearchDoc, SearchIndex, natural_cmp, tokenize};

    /// Invented items, mapped as a board maps its items: the short title,
    /// the parent's short title, and type, state and person.
    fn index() -> SearchIndex {
        let doc = |id: u64, title: &str, parent: &str, kind: &str, state: &str| {
            SearchDoc::new(id.to_string(), title)
                .number(id)
                .parent(parent)
                .meta(format!("{kind} {state} Doe, Jane"))
        };
        SearchIndex::new(vec![
            doc(
                1204258,
                "Write the crew onboarding guide for the job board",
                "",
                "Product Backlog Item",
                "New",
            ),
            doc(
                1204302,
                "Add a reader role to the sample module",
                "Write the crew onboarding guide for the job board",
                "Task",
                "To Do",
            ),
            doc(
                1258950,
                "Plan the job route for the harbour demo",
                "",
                "Task",
                "Done",
            ),
            doc(1259313, "Tidy the sample lint rules", "", "Task", "To Do"),
        ])
    }

    fn ids(index: &SearchIndex, query: &str) -> Vec<String> {
        index
            .search(query, 20)
            .into_iter()
            .map(|hit| index.docs()[hit.index].id.clone())
            .collect()
    }

    #[test]
    fn tokenize_lowercases_strips_accents_and_stop_words() {
        assert_eq!(
            tokenize("The Café-Onboarding of Ops"),
            ["cafe", "onboarding", "ops"]
        );
        assert_eq!(
            tokenize("ﬁle Ｗide"),
            ["file", "wide"],
            "NFKD folds compatibility forms"
        );
    }

    #[test]
    fn the_last_word_matches_as_a_prefix_while_typing() {
        let index = index();
        assert_eq!(ids(&index, "onbo")[0], "1204258");
        // "job" is a whole term, so it matches exactly, not as a prefix;
        // matching both words (the child through its parent's title) outranks
        // matching one.
        assert_eq!(ids(&index, "job onbo"), ["1204258", "1204302", "1258950"]);
    }

    #[test]
    fn parent_titles_make_children_findable_below_the_parent() {
        assert_eq!(ids(&index(), "onboarding"), ["1204258", "1204302"]);
    }

    #[test]
    fn items_matching_more_words_rank_first() {
        assert_eq!(ids(&index(), "harbour route")[0], "1258950");
    }

    #[test]
    fn numbers_match_ids_by_prefix_and_exact_ids_rank_first() {
        let index = index();
        assert_eq!(ids(&index, "1258950")[0], "1258950");
        assert_eq!(ids(&index, "#1258950")[0], "1258950");
        assert_eq!(ids(&index, "12043"), ["1204302"]);
    }

    #[test]
    fn empty_queries_return_nothing_and_the_limit_holds() {
        let index = index();
        assert!(ids(&index, "  ").is_empty());
        assert!(ids(&index, "the of").is_empty());
        assert_eq!(index.search("task", 2).len(), 2);
    }

    #[test]
    fn ids_compare_numbers_as_numbers() {
        use std::cmp::Ordering::Less;
        assert_eq!(natural_cmp("item-9", "item-10"), Less);
        assert_eq!(natural_cmp("a", "B"), Less);
    }

    #[test]
    fn inverted_postings_match_bm25f_exact_prefix_and_revision_semantics() {
        let first = index();
        let second = SearchIndex::new(first.docs()[..3].to_vec());
        assert_ne!(first.revision(), second.revision());
        assert!(second.revision() > first.revision());

        let prefix_hits = first.search("onbo", 10);
        let exact_hits = first.search("onboarding ", 10);
        assert_eq!(prefix_hits.len(), exact_hits.len());
        for (a, b) in prefix_hits.iter().zip(&exact_hits) {
            assert_eq!(a.index, b.index);
            assert!((a.score - b.score).abs() < 1e-12);
        }

        // Exact term with trailing space does not expand to longer prefixed terms.
        let with_plural = SearchIndex::new(vec![
            SearchDoc::new("1", "job"),
            SearchDoc::new("2", "jobs"),
        ]);
        assert_eq!(ids(&with_plural, "job "), ["1"]);
        assert_eq!(ids(&with_plural, "job"), ["1", "2"]);

        // Removing the fourth document drops its match from the rebuilt index.
        assert_eq!(ids(&first, "lint"), ["1259313"]);
        assert!(ids(&second, "lint").is_empty());
    }
}
