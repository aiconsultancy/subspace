//! Pairs the blocks of two versions, and the words of a block both have.

use std::{hash::Hash, ops::Range, time::Instant};

use similar::{Algorithm, DiffOp, capture_diff_slices_deadline};

use super::{
    Side,
    blocks::{Block, Kind, count},
    written::Written,
};

/// The longest text, in bytes, that is compared word by word.
const LONGEST_BY_WORD: usize = 20_000;
/// How many blocks down the old version a changed one is looked for.
const NEAR: usize = 8;

pub(super) struct Merged {
    pub(super) written: Written,
    deadline: Instant,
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
            written: Written::default(),
            deadline,
        }
    }

    pub(super) fn blocks(&mut self, old: &[Block<'_>], new: &[Block<'_>]) {
        let [old_keys, new_keys] =
            [old, new].map(|blocks| blocks.iter().map(Block::key).collect::<Vec<_>>());
        for op in self.ops(&old_keys, &new_keys) {
            let (old, new) = (&old[op.old_range()], &new[op.new_range()]);
            if matches!(op, DiffOp::Equal { .. }) {
                self.written.whole(Side::Both, new);
            } else {
                self.replaced(old, new);
            }
        }
    }

    fn ops<T: Eq + Hash>(&self, old: &[T], new: &[T]) -> Vec<DiffOp> {
        capture_diff_slices_deadline(Algorithm::Patience, old, new, Some(self.deadline))
    }

    /// Shows a new block as a change to the old one it came from, when one is
    /// near. The rest shows whole.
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
            self.apart(&old[..removed], &new[..added]);
            self.pair(block, &words);
            (old, new, added) = (&old[removed + 1..], &new[added + 1..], 0);
        }
        self.apart(old, new);
    }

    /// Shows what only one version has. An item that is further in than the
    /// one that is gone comes first, or it would show as a part of that one.
    fn apart(&mut self, old: &[Block<'_>], new: &[Block<'_>]) {
        let [out, within] = [old, new].map(|blocks| blocks.first().map_or(0, |block| block.depth));
        let mut sides = [(Side::Old, old), (Side::New, new)];
        if 0 < out && out < within {
            sides.reverse();
        }
        for (side, blocks) in sides {
            self.written.whole(side, blocks);
        }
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

    /// Shows the new version's block with what changed in it.
    fn pair(&mut self, block: &Block<'_>, words: &Rewrite<'_>) {
        if words.is_empty() {
            return self.written.whole(Side::Both, std::slice::from_ref(block));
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
            self.written.lines(Side::Both, block, lines);
            return;
        }
        self.written.start(Side::Both, block);
        if !words.alike() {
            self.written.replace(&words.old, &words.new);
            return;
        }
        for Run { same, old, new } in words.runs() {
            if same {
                self.written.same(&words.new[new]);
            } else {
                self.written.replace(&words.old[old], &words.new[new]);
            }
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
