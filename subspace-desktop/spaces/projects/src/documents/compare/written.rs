//! Writes the merged text as Markdown, in which each block is where its own
//! version has it.

use super::{
    Side, Span,
    blocks::{Block, Kind, count, nesting},
};

/// So far in from the text around it, a line is code.
const CODE_INDENT: usize = 4;

#[derive(Default)]
pub(super) struct Written {
    pub(super) spans: Vec<Span>,
    /// Whether anything differs.
    pub(super) changed: bool,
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

impl Written {
    /// Shows the blocks as they are in the version of `side`.
    pub(super) fn whole(&mut self, side: Side, blocks: &[Block<'_>]) {
        for block in blocks {
            if block.kind == Kind::Verbatim && side != Side::Both {
                self.lines(side, block, block.pieces.iter().map(|line| (side, *line)));
            } else {
                self.start(side, block);
                self.push(side, block.text);
            }
        }
    }

    /// The words that both versions have.
    pub(super) fn same(&mut self, words: &[&str]) {
        self.push(Side::Both, &joined(words));
    }

    /// `new` after `old`, with a space between when both have words.
    pub(super) fn replace(&mut self, old: &[&str], new: &[&str]) {
        let apart = count(old) > 0 && count(new) > 0;
        self.push(Side::Old, &joined(old));
        self.push(Side::Both, if apart { " " } else { "" });
        self.push(Side::New, &joined(new));
    }

    /// Shows a block that marks would break by its changed lines, as code in
    /// its place.
    pub(super) fn lines<'a>(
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
    pub(super) fn start(&mut self, side: Side, block: &Block<'_>) {
        let marked = block.is_marked();
        let apart = match &self.last {
            None => "",
            Some(_) if block.before.is_empty() => "\n\n",
            Some(last) if block.cannot_follow_text() && !last.marked => "\n\n",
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
