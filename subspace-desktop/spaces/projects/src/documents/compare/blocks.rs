//! The blocks a comparison lines up, where the parser of the rich text finds
//! them. A paragraph or a heading can carry marks between its words, and
//! everything else, such as code or a table, has to stay whole.

use std::ops::Range;

use markdown::{mdast::Node, to_mdast};
use subspace_framework::dashboard::rich::parse_options;

/// What a list item or a quote puts before each of its lines.
const NESTING: [char; 3] = [' ', '\t', '>'];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Kind {
    Text,
    Verbatim,
}

pub(super) struct Block<'a> {
    pub(super) kind: Kind,
    /// The line break and the empty lines after the block before it.
    pub(super) before: &'a str,
    /// The indent, and the marks of the quotes, items and heading it is in.
    pub(super) prefix: &'a str,
    pub(super) text: &'a str,
    /// How many list items and quotes it is in.
    depth: usize,
    /// What a change to it is made of: the words of a text, and its lines
    /// without their nesting if it has to stay whole.
    pub(super) pieces: Vec<&'a str>,
}

impl Block<'_> {
    /// Equal for blocks that read the same.
    pub(super) fn key(&self) -> (Kind, usize, &str, &str) {
        (self.kind, self.depth, self.prefix, self.text)
    }

    /// Whether one can be the other with some words changed. The number of a
    /// list item is no difference, as one new item changes all after it.
    pub(super) fn is_like(&self, other: &Self) -> bool {
        (self.kind, self.depth) == (other.kind, other.depth)
            && unnumbered(self.prefix) == unnumbered(other.prefix)
    }

    /// Whether a mark of its own starts it, as with a heading or a list item.
    /// Without one it would run on from the line before.
    pub(super) fn is_marked(&self) -> bool {
        self.kind == Kind::Text && !self.prefix.trim_matches(NESTING).is_empty()
    }

    /// Whether it would be read as more of a text right before it that is not in
    /// its list, as the line of an item with another number than 1 is.
    pub(super) fn cannot_follow_text(&self) -> bool {
        let marker = self.prefix.trim();
        marker.starts_with(|c: char| c.is_ascii_digit())
            && !marker.starts_with("1.")
            && !marker.starts_with("1)")
    }
}

fn unnumbered(prefix: &str) -> String {
    let marker = prefix.trim();
    match marker.trim_start_matches(|c: char| c.is_ascii_digit()) {
        rest if rest.len() < marker.len() => format!("1{rest}"),
        rest => rest.to_owned(),
    }
}

/// What a block's other lines start with if its first one has `prefix`.
pub(super) fn nesting(prefix: &str) -> String {
    let line = prefix.rsplit('\n').next().unwrap_or_default();
    line.chars()
        .map(|c| if NESTING.contains(&c) { c } else { ' ' })
        .collect()
}

pub(super) fn split(source: &str) -> Vec<Block<'_>> {
    let mut blocks = Blocks {
        source,
        found: Vec::new(),
        depth: 0,
        read: 0,
    };
    match to_mdast(source, &parse_options()) {
        Ok(tree) => blocks.collect(&tree),
        Err(_) => blocks.push(0..source.len(), None),
    }
    blocks.found
}

struct Blocks<'a> {
    source: &'a str,
    found: Vec<Block<'a>>,
    /// How many list items and quotes are around the next one.
    depth: usize,
    /// Where the last one ends.
    read: usize,
}

impl<'a> Blocks<'a> {
    /// Adds the blocks in `node`, or `node` itself.
    fn collect(&mut self, node: &Node) {
        let children = node.children().map_or(&[][..], Vec::as_slice);
        let at = range(node);
        match node {
            Node::Root(_) | Node::List(_) if !children.is_empty() => {
                children.iter().for_each(|child| self.collect(child));
            }
            Node::Blockquote(_) | Node::ListItem(_) if !children.is_empty() => {
                self.depth += 1;
                children.iter().for_each(|child| self.collect(child));
                self.depth -= 1;
            }
            Node::Root(_) => {}
            // The line under a text that makes a heading of it stays with it.
            Node::Heading(_) if self.source[at.clone()].contains('\n') => self.push(at, None),
            Node::Paragraph(_) | Node::Heading(_) => {
                let start = children.first().map_or(at.end, |child| range(child).start);
                let end = children.last().map_or(at.end, |child| range(child).end);
                let pieces = inline(self.source, children, end);
                self.push(start..end, Some(pieces));
            }
            _ => self.push(at, None),
        }
    }

    /// Adds the block at `at`, which has to stay whole unless it has `inline`
    /// pieces.
    fn push(&mut self, at: Range<usize>, inline: Option<Vec<&'a str>>) {
        let text = self.source[at.clone()].trim_end_matches('\n');
        let (before, prefix) = self.lead(at.start);
        let (kind, pieces) = match inline {
            Some(pieces) => (Kind::Text, pieces),
            None => (Kind::Verbatim, lines(text, &nesting(prefix))),
        };
        self.read = at.start + text.len();
        self.found.push(Block {
            kind,
            before,
            prefix,
            text,
            depth: self.depth,
            pieces,
        });
    }

    /// What there is before the block at `start`: the empty lines, then its
    /// own prefix. What closes the last block's line, as marks after a
    /// heading, is left out.
    fn lead(&self, start: usize) -> (&'a str, &'a str) {
        let lead = &self.source[self.read..start];
        let first = self.found.is_empty();
        let lead = match lead.find('\n') {
            Some(end) if !first => &lead[end..],
            _ => lead,
        };
        let empty = lead
            .split_inclusive('\n')
            .take_while(|line| line.ends_with('\n') && line.trim_matches(NESTING).trim().is_empty())
            .map(str::len)
            .sum();
        let (before, prefix) = lead.split_at(empty);
        (if first { "" } else { before }, prefix)
    }
}

fn range(node: &Node) -> Range<usize> {
    node.position()
        .map_or(0..0, |at| at.start.offset..at.end.offset)
}

fn lines<'a>(text: &'a str, nesting: &str) -> Vec<&'a str> {
    let (first, rest) = text.split_once('\n').unwrap_or((text, ""));
    let rest = rest.lines().map(|line| unnested(line, nesting));
    std::iter::once(first).chain(rest).collect()
}

/// `line` without the marks of `nesting`, as far as it has them. Any other is
/// its own, such as a `>` in quoted code.
fn unnested<'a>(line: &'a str, nesting: &str) -> &'a str {
    nesting.chars().fold(line, |line, mark| {
        // A quote's mark can be a little further in than on the first line.
        let from = if mark == '>' { line.trim_start() } else { line };
        from.strip_prefix(mark).unwrap_or(line)
    })
}

/// The pieces of the text that `nodes` make up to `end`. Marks inside code, a
/// link or emphasis would break it, so each of those is one piece.
fn inline<'a>(source: &'a str, nodes: &[Node], end: usize) -> Vec<&'a str> {
    let starts = nodes.iter().map(|node| range(node).start);
    let ends = starts.clone().skip(1).chain([end]);
    let pieces = nodes
        .iter()
        .zip(starts.zip(ends))
        .flat_map(|(node, (start, end))| {
            // Up to the next one, as a quote's marks can come between the two.
            let text = &source[start..end];
            match node {
                Node::Text(_) => words(text),
                _ => vec![text],
            }
        });
    pieces.collect()
}

/// Words, the space between them, and each other mark with what it escapes.
fn words(text: &str) -> Vec<&str> {
    let mut words = Vec::new();
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let run = |holds: fn(char) -> bool| rest.find(|c| !holds(c)).unwrap_or(rest.len());
        let space = run(char::is_whitespace);
        let length = if rest[..space].contains('\n') {
            // In a quote the next line starts with its marks.
            run(|c| c.is_whitespace() || c == '>')
        } else if space > 0 {
            space
        } else if first == '\\' {
            1 + rest[1..].chars().next().map_or(0, char::len_utf8)
        } else {
            run(|c| c.is_alphanumeric() || c == '_').max(first.len_utf8())
        };
        let (word, after) = rest.split_at(length);
        words.push(word);
        rest = after;
    }
    words
}

/// How many of the pieces are more than space and punctuation.
pub(super) fn count(pieces: &[&str]) -> usize {
    let is_word = |piece: &&&str| piece.contains(char::is_alphanumeric);
    pieces.iter().filter(is_word).count()
}
