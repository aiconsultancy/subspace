//! Merges the blocks of two versions, and the words of a block both have.

use std::{hash::Hash, ops::Range, time::Instant};

use similar::{Algorithm, DiffOp, capture_diff_slices_deadline};

use super::{
    Side, Span,
    blocks::{Block, Kind, nesting},
};

/// The longest text, in bytes, that is compared word by word.
const LONGEST_BY_WORD: usize = 20_000;
/// How many blocks down the old version a changed one is looked for.
const NEAR: usize = 8;
/// So far in from the text around it, a line is code.
const CODE_INDENT: usize = 4;

pub(super) struct Merged {
    pub(super) spans: Vec<Span>,
    /// Whether anything differs.
    pub(super) changed: bool,
    deadline: Instant,
    last: Option<Last>,
}

/// The block that was shown last.
struct Last {
    side: Side,
    marked: bool,
    /// How far in the text of the list item it is in starts.
    width: usize,
}

impl Last {
    /// Whether a block of `side` comes right after it in its version.
    fn leads_to(&self, side: Side) -> bool {
        self.side == side || matches!((self.side, side), (Side::Both, _) | (Side::New, Side::Both))
    }
}

/// Two texts are one rewritten, and not two, while they have at most this many
/// words together for each word they share.
const WORDS_PER_SHARED: usize = 5;

/// The pieces of one block's text next to those of another's.
struct Rewrite<'a> {
    old: Vec<&'a str>,
    new: Vec<&'a str>,
    ops: Vec<DiffOp>,
}

/// A stretch both have, or one that stands in the place of another.
struct Run {
    same: bool,
    old: Range<usize>,
    new: Range<usize>,
}

impl Rewrite<'_> {
    fn is_empty(&self) -> bool {
        self.ops.iter().all(|op| matches!(op, DiffOp::Equal { .. }))
    }

    /// Whether one is the other with some changes.
    fn alike(&self) -> bool {
        let same: usize = self
            .ops
            .iter()
            .filter(|op| matches!(op, DiffOp::Equal { .. }))
            .map(|op| count(&self.new[op.new_range()]))
            .sum();
        WORDS_PER_SHARED * same >= count(&self.old) + count(&self.new)
    }

    /// A word alone between two changes joins them, so a sentence that was
    /// written again reads as one change.
    fn runs(&self) -> Vec<Run> {
        let mut runs: Vec<Run> = Vec::new();
        for (at, op) in self.ops.iter().enumerate() {
            let (old, new) = (op.old_range(), op.new_range());
            let between = at > 0 && at + 1 < self.ops.len();
            let same = matches!(op, DiffOp::Equal { .. })
                && !(between && count(&self.new[new.clone()]) <= 1);
            match runs.last_mut() {
                Some(last) if last.same == same => {
                    last.old.end = old.end;
                    last.new.end = new.end;
                }
                _ => runs.push(Run { same, old, new }),
            }
        }
        runs
    }
}

impl Merged {
    pub(super) fn new(deadline: Instant) -> Self {
        Self {
            spans: Vec::new(),
            changed: false,
            deadline,
            last: None,
        }
    }

    pub(super) fn blocks(&mut self, old: &[Block<'_>], new: &[Block<'_>]) {
        let [old_keys, new_keys] =
            [old, new].map(|blocks| blocks.iter().map(Block::key).collect::<Vec<_>>());
        for op in self.ops(&old_keys, &new_keys) {
            let (old, new) = (&old[op.old_range()], &new[op.new_range()]);
            if matches!(op, DiffOp::Equal { .. }) {
                self.whole(Side::Both, new);
            } else {
                self.replaced(old, new);
            }
        }
    }

    fn ops<T: Eq + Hash>(&self, old: &[T], new: &[T]) -> Vec<DiffOp> {
        capture_diff_slices_deadline(Algorithm::Patience, old, new, Some(self.deadline))
    }

    /// Shows a new block as a change to the old one it came from, when one is
    /// near. The rest shows whole, the old version's first.
    fn replaced(&mut self, mut old: &[Block<'_>], mut new: &[Block<'_>]) {
        let alone = old.len() == 1 && new.len() == 1;
        let mut added = 0;
        while let Some(block) = new.get(added) {
            let near = old.iter().take(NEAR).enumerate();
            let pair = near
                .filter(|(_, old)| old.is_like(block))
                .find_map(|(at, old)| {
                    let words = self.compare(old, block)?;
                    (alone || words.alike()).then_some((at, words))
                });
            let Some((removed, words)) = pair else {
                added += 1;
                continue;
            };
            self.whole(Side::Old, &old[..removed]);
            self.whole(Side::New, &new[..added]);
            self.pair(block, &words);
            (old, new, added) = (&old[removed + 1..], &new[added + 1..], 0);
        }
        self.whole(Side::Old, old);
        self.whole(Side::New, new);
    }

    /// The words of two blocks, unless they are too long or time is up.
    fn compare<'a>(&self, old: &Block<'a>, new: &Block<'a>) -> Option<Rewrite<'a>> {
        let long = old.text.len().max(new.text.len()) > LONGEST_BY_WORD;
        if long || Instant::now() >= self.deadline {
            return None;
        }
        let key: fn(&'a str) -> &'a str = match new.kind {
            Kind::Text => word_key,
            Kind::Verbatim => |line| line,
        };
        let (old, new) = (old.pieces.clone(), new.pieces.clone());
        let [old_keys, new_keys] =
            [&old, &new].map(|pieces| pieces.iter().map(|piece| key(piece)).collect::<Vec<_>>());
        let ops = self.ops(&old_keys, &new_keys);
        Some(Rewrite { old, new, ops })
    }

    fn whole(&mut self, side: Side, blocks: &[Block<'_>]) {
        for block in blocks {
            if block.kind == Kind::Verbatim && side != Side::Both {
                self.lines(side, block, block.pieces.iter().map(|line| (side, *line)));
            } else {
                self.start(side, block);
                self.push(side, block.text);
            }
        }
    }

    /// Shows the new version's block with what changed in it.
    fn pair(&mut self, block: &Block<'_>, words: &Rewrite<'_>) {
        if words.is_empty() {
            return self.whole(Side::Both, std::slice::from_ref(block));
        }
        if block.kind == Kind::Verbatim {
            let lines = words.ops.iter().flat_map(|op| {
                let (old, new) = match op {
                    DiffOp::Equal { .. } => (None, Side::Both),
                    _ => (Some(op.old_range()), Side::New),
                };
                let old = words.old[old.unwrap_or_default()].iter();
                let old = old.map(|line| (Side::Old, *line));
                old.chain(
                    words.new[op.new_range()]
                        .iter()
                        .map(move |line| (new, *line)),
                )
            });
            self.lines(Side::Both, block, lines);
            return;
        }
        self.start(Side::Both, block);
        if !words.alike() {
            self.replace(&words.old, &words.new);
            return;
        }
        for Run { same, old, new } in words.runs() {
            if same {
                self.push(Side::Both, &joined(&words.new[new]));
            } else {
                self.replace(&words.old[old], &words.new[new]);
            }
        }
    }

    /// `new` after `old`, with a space between when both have words.
    fn replace(&mut self, old: &[&str], new: &[&str]) {
        let apart = count(old) > 0 && count(new) > 0;
        self.push(Side::Old, &joined(old));
        self.push(Side::Both, if apart { " " } else { "" });
        self.push(Side::New, &joined(new));
    }

    /// Shows a block that marks would break by its changed lines, as code in
    /// its place.
    fn lines<'a>(
        &mut self,
        side: Side,
        block: &Block<'_>,
        lines: impl Iterator<Item = (Side, &'a str)>,
    ) {
        let nesting = nesting(self.fitting(block.prefix));
        let mut text = String::new();
        for (side, line) in lines {
            text.push_str(match side {
                Side::Both => " ",
                Side::Old => "-",
                Side::New => "+",
            });
            text.push_str(line);
            text.push('\n');
            text.push_str(&nesting);
        }
        let mut fence = "```".to_owned();
        while text.contains(&fence) {
            fence.push('`');
        }
        self.start(side, block);
        self.push(Side::Both, &format!("{fence}diff\n{nesting}{text}{fence}"));
        self.changed = true;
    }

    /// Begins a block of `side`. One that follows its own neighbour does it as
    /// in its version. Any other gets an empty line, or it could become part
    /// of the last one, unless both have a mark that keeps them apart.
    fn start(&mut self, side: Side, block: &Block<'_>) {
        let marked = block.is_marked();
        let apart = match &self.last {
            None => "",
            Some(_) if block.before.is_empty() => "\n\n",
            Some(last) if block.is_counted_on() && !last.marked => "\n\n",
            Some(last)
                if last.leads_to(side) || is_spaced(block.before) || (last.marked && marked) =>
            {
                block.before
            }
            Some(_) => "\n\n",
        };
        let prefix = self.fitting(block.prefix);
        // Only a list item holds what is as far in as its text.
        let item = prefix.split(['#', '>']).next().unwrap_or_default();
        self.last = Some(Last {
            side,
            marked,
            width: width(&nesting(item)),
        });
        self.push(Side::Both, apart);
        self.push(Side::Both, prefix);
    }

    /// `prefix` without an indent that has no meaning after the last block.
    /// What belongs to a list item can come after a text that is not in the
    /// list, where the indent would make code of it.
    fn fitting<'a>(&self, prefix: &'a str) -> &'a str {
        let inner = prefix.trim_start();
        let indent = width(&prefix[..prefix.len() - inner.len()]);
        let around = self.last.as_ref().map_or(0, |last| last.width);
        if indent < around + CODE_INDENT {
            prefix
        } else {
            inner
        }
    }

    fn push(&mut self, side: Side, text: &str) {
        self.changed |= side != Side::Both;
        match self.spans.last_mut() {
            _ if text.is_empty() => {}
            Some(last) if last.side == side => last.text.push_str(text),
            _ => self.spans.push(Span {
                side,
                text: text.to_owned(),
            }),
        }
    }
}

/// What two words are compared by. Where a paragraph's lines break is no
/// change to it.
fn word_key(word: &str) -> &str {
    if word.starts_with(char::is_whitespace) {
        " "
    } else {
        word
    }
}

/// The words as Markdown. A mark that starts code or a formula has nothing to
/// close it in its own version, and must not find that in the other one.
fn joined(words: &[&str]) -> String {
    let words = words.iter().map(|word| match *word {
        "`" => "\\`",
        "$" => "\\$",
        word => word,
    });
    words.collect()
}

/// Whether an empty line comes before the block that has it before it.
fn is_spaced(before: &str) -> bool {
    before.matches('\n').count() > 1
}

fn width(indent: &str) -> usize {
    let columns = indent
        .chars()
        .map(|c| if c == '\t' { CODE_INDENT } else { 1 });
    columns.sum()
}

/// How many of the pieces are more than space and punctuation.
fn count(pieces: &[&str]) -> usize {
    let is_word = |piece: &&&str| piece.contains(char::is_alphanumeric);
    pieces.iter().filter(is_word).count()
}
