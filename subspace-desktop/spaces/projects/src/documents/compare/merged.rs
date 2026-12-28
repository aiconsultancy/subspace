//! Merges the blocks of two versions, and the words of a block both have.

use std::{hash::Hash, ops::Range, time::Instant};

use similar::{Algorithm, DiffOp, capture_diff_slices_deadline};

use super::{
    Side, Span,
    blocks::{Block, Kind},
    words,
};

/// The longest text, in bytes, that is compared word by word.
const LONGEST_BY_WORD: usize = 20_000;
/// How many blocks down the old version a changed one is looked for.
const NEAR: usize = 8;

pub(super) struct Merged {
    pub(super) spans: Vec<Span>,
    /// Whether anything differs.
    pub(super) changed: bool,
    deadline: Instant,
    /// The last block, and whether it was a paragraph.
    last: Option<(Kind, bool)>,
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
    /// Whether one is the other with some changes.
    fn alike(&self) -> bool {
        let same: usize = self
            .ops
            .iter()
            .filter(|op| matches!(op, DiffOp::Equal { .. }))
            .map(|op| words::count(&self.new[op.new_range()]))
            .sum();
        WORDS_PER_SHARED * same >= words::count(&self.old) + words::count(&self.new)
    }

    /// A word alone between two changes joins them, so a sentence that was
    /// written again reads as one change.
    fn runs(&self) -> Vec<Run> {
        let mut runs: Vec<Run> = Vec::new();
        for (at, op) in self.ops.iter().enumerate() {
            let (old, new) = (op.old_range(), op.new_range());
            let between = at > 0 && at + 1 < self.ops.len();
            let same = matches!(op, DiffOp::Equal { .. })
                && !(between && words::count(&self.new[new.clone()]) <= 1);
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
        let split: fn(&'a str) -> Vec<&'a str> = match new.kind {
            Kind::Text => words::split,
            Kind::Verbatim => |text| text.lines().collect(),
        };
        let (old, new) = (split(old.text), split(new.text));
        let [old_keys, new_keys] = [&old, &new].map(|pieces| {
            pieces
                .iter()
                .map(|piece| words::key(piece))
                .collect::<Vec<_>>()
        });
        let ops = self.ops(&old_keys, &new_keys);
        Some(Rewrite { old, new, ops })
    }

    fn whole(&mut self, side: Side, blocks: &[Block<'_>]) {
        for block in blocks {
            if block.kind == Kind::Verbatim && side != Side::Both {
                self.lines(block, block.text.lines().map(|line| (side, line)));
            } else {
                self.start(block);
                self.push(side, block.text);
            }
        }
    }

    /// Shows the new version's block with what changed in it.
    fn pair(&mut self, block: &Block<'_>, words: &Rewrite<'_>) {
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
            self.lines(block, lines);
            return;
        }
        self.start(block);
        if !words.alike() {
            self.replace(&words.old, &words.new);
            return;
        }
        for Run { same, old, new } in words.runs() {
            if same {
                self.push(Side::Both, &words.new[new].concat());
            } else {
                self.replace(&words.old[old], &words.new[new]);
            }
        }
    }

    /// `new` after `old`, with a space between when both have words.
    fn replace(&mut self, old: &[&str], new: &[&str]) {
        let apart = words::count(old) > 0 && words::count(new) > 0;
        self.push(Side::Old, &old.concat());
        self.push(Side::Both, if apart { " " } else { "" });
        self.push(Side::New, &new.concat());
    }

    /// Shows lines that marks would break as changed code.
    fn lines<'a>(&mut self, block: &Block<'_>, lines: impl Iterator<Item = (Side, &'a str)>) {
        let mut text = String::new();
        for (side, line) in lines {
            text.push_str(match side {
                Side::Both => " ",
                Side::Old => "-",
                Side::New => "+",
            });
            text.push_str(line);
            text.push('\n');
        }
        let mut fence = "```".to_owned();
        while text.contains(&fence) {
            fence.push('`');
        }
        self.start(block);
        self.push(Side::Both, &format!("{fence}diff\n{text}{fence}"));
        self.changed = true;
    }

    /// Begins a block, apart from the last one if that would take it in.
    fn start(&mut self, block: &Block<'_>) {
        let paragraph = block.is_paragraph();
        let apart = match self.last {
            None => "",
            Some((Kind::Verbatim, _)) => "\n\n",
            Some((Kind::Text, last)) => {
                let joins = block.kind == Kind::Text && (last || paragraph);
                if block.spaced || joins { "\n\n" } else { "\n" }
            }
        };
        self.last = Some((block.kind, paragraph));
        self.push(Side::Both, apart);
        self.push(Side::Both, block.prefix);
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
