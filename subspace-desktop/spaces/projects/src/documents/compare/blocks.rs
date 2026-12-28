//! Splits Markdown into the blocks a comparison lines up: a heading, a list
//! item, a paragraph, or a run that has to stay whole, such as a table.

/// The indent at which a line is code instead of text.
const CODE_INDENT: usize = 4;
const LONGEST_HEADING: usize = 6;
const SHORTEST_FENCE: usize = 3;
const SHORTEST_RULE: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(super) enum Kind {
    /// Text that can carry marks between its words.
    Text,
    /// Code, a table, HTML, a rule or a link's address, which marks break.
    Verbatim,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Block<'a> {
    pub(super) kind: Kind,
    /// The indent, and what makes the text a heading, an item or a quote.
    pub(super) prefix: &'a str,
    pub(super) text: &'a str,
    /// Whether an empty line comes before it.
    pub(super) spaced: bool,
}

impl Block<'_> {
    /// Equal for blocks that read the same.
    pub(super) fn key(&self) -> (Kind, &str, &str) {
        (self.kind, self.prefix, self.text)
    }

    /// Whether one can be the other with some words changed. The number of a
    /// list item is no difference, as one new item changes all after it.
    pub(super) fn is_like(&self, other: &Self) -> bool {
        self.kind == other.kind && unnumbered(self.prefix) == unnumbered(other.prefix)
    }

    /// Whether it is a paragraph, which runs on into one right after it.
    pub(super) fn is_paragraph(&self) -> bool {
        self.kind == Kind::Text && self.prefix.trim().is_empty()
    }
}

fn unnumbered(prefix: &str) -> String {
    let marker = prefix.trim();
    match marker.trim_start_matches(|c: char| c.is_ascii_digit()) {
        rest if rest.len() < marker.len() => format!("1{rest}"),
        rest => rest.to_owned(),
    }
}

struct Line<'a> {
    text: &'a str,
    start: usize,
}

impl Line<'_> {
    fn blank(&self) -> bool {
        self.text.trim().is_empty()
    }

    fn indent(&self) -> usize {
        self.text.len() - self.text.trim_start_matches(' ').len()
    }

    fn end(&self) -> usize {
        self.start + self.text.len()
    }
}

pub(super) fn split(source: &str) -> Vec<Block<'_>> {
    let mut start = 0;
    let lines: Vec<_> = source
        .split('\n')
        .map(|text| {
            let line = Line { text, start };
            start = line.end() + 1;
            line
        })
        .collect();
    let mut blocks: Vec<Block<'_>> = Vec::new();
    // Where the last block starts, and whether it can take another line.
    let mut open: Option<usize> = None;
    let mut spaced = true;
    let mut in_list = false;
    let mut at = 0;
    while let Some(line) = lines.get(at) {
        if line.blank() {
            (spaced, open) = (true, None);
            at += 1;
            continue;
        }
        let whole = whole_run(&lines[at..], spaced && !in_list);
        let marker = Marker::of(line.text);
        if let (None, false, Some(start), Some(last)) =
            (whole, marker.starts_block, open, blocks.last_mut())
        {
            last.text = &source[start..line.end()];
            at += 1;
            continue;
        }
        let used = whole.unwrap_or(1);
        let (kind, prefix) = match whole {
            Some(_) => (Kind::Verbatim, 0),
            None => (Kind::Text, marker.len),
        };
        let text = &source[line.start..lines[at + used - 1].end()];
        in_list = marker.is_item || (in_list && line.indent() > 0);
        open = (kind == Kind::Text && !marker.is_line).then_some(line.start + prefix);
        blocks.push(Block {
            kind,
            prefix: &text[..prefix],
            text: &text[prefix..],
            spaced,
        });
        spaced = false;
        at += used;
    }
    blocks
}

/// How many of `lines` the block that starts them has to stay whole for.
fn whole_run(lines: &[Line<'_>], indented_code: bool) -> Option<usize> {
    let line = lines.first()?;
    let text = line.text.trim_start();
    let run = if let Some(fence) = fence(text) {
        let closing = until(lines, |line| closes(fence, line.text.trim()));
        (closing + 1).min(lines.len())
    } else if is_table(text, lines.get(1)) || is_html(text) {
        until(lines, |line| line.blank())
    } else if indented_code && line.indent() >= CODE_INDENT {
        until(lines, |line| !line.blank() && line.indent() < CODE_INDENT)
    } else if is_rule(text) || is_link_definition(text) {
        1
    } else {
        return None;
    };
    let blank = lines[..run].iter().rev().take_while(|line| line.blank());
    Some(run - blank.count())
}

/// How many of `lines` come before one after the first that `ends` them.
fn until(lines: &[Line<'_>], ends: impl Fn(&Line<'_>) -> bool) -> usize {
    let after = lines.iter().skip(1).position(ends);
    after.map_or(lines.len(), |after| after + 1)
}

/// The run of marks that opens fenced code, which one as long closes.
fn fence(text: &str) -> Option<&str> {
    ['`', '~'].into_iter().find_map(|mark| {
        let length = text.len() - text.trim_start_matches(mark).len();
        (length >= SHORTEST_FENCE).then(|| &text[..length])
    })
}

fn closes(fence: &str, line: &str) -> bool {
    line.starts_with(fence) && only(line, &fence[..1])
}

fn is_link_definition(text: &str) -> bool {
    text.starts_with('[') && text.contains("]: ")
}

fn is_table(text: &str, next: Option<&Line<'_>>) -> bool {
    text.contains('|')
        && next.is_some_and(|next| next.text.contains('-') && only(next.text, "|:- "))
}

fn is_html(text: &str) -> bool {
    text.strip_prefix('<').is_some_and(|tag| {
        tag.starts_with(|c: char| c.is_ascii_alphabetic() || "/!?".contains(c))
            && !tag.starts_with("http")
    })
}

/// A rule, or the line that makes a heading of the text above it.
fn is_rule(text: &str) -> bool {
    let text = text.trim_end();
    only(text, "=")
        || ["- ", "* ", "_ "]
            .into_iter()
            .any(|marks| only(text, marks) && text.replace(' ', "").len() >= SHORTEST_RULE)
}

fn only(text: &str, allowed: &str) -> bool {
    text.chars().all(|c| allowed.contains(c))
}

/// What a line starts with before its text.
struct Marker {
    len: usize,
    starts_block: bool,
    is_item: bool,
    /// Whether the block ends with the line, as a heading and a quote do.
    is_line: bool,
}

impl Marker {
    fn of(line: &str) -> Self {
        let mut rest = line.trim_start_matches(' ');
        let mut quoted = false;
        while let Some(quote) = rest.strip_prefix('>') {
            rest = quote.trim_start_matches(' ');
            quoted = true;
        }
        let heading = after_heading(rest);
        let item = after_item(rest);
        let rest = heading.or(item).unwrap_or(rest);
        Self {
            len: line.len() - rest.len(),
            starts_block: quoted || heading.is_some() || item.is_some(),
            is_item: item.is_some(),
            is_line: quoted || heading.is_some(),
        }
    }
}

fn after_heading(line: &str) -> Option<&str> {
    let rest = line.trim_start_matches('#');
    let level = line.len() - rest.len();
    ((1..=LONGEST_HEADING).contains(&level) && rest.starts_with(' ')).then(|| rest.trim_start())
}

/// The text of a list item, after its check box if it has one.
fn after_item(line: &str) -> Option<&str> {
    let number = line.trim_start_matches(|c: char| c.is_ascii_digit());
    let rest = if number.len() < line.len() {
        number.strip_prefix(['.', ')'])
    } else {
        line.strip_prefix(['-', '*', '+'])
    }?;
    if !rest.is_empty() && !rest.starts_with(' ') {
        return None;
    }
    let text = rest.trim_start();
    let checked = ["[ ] ", "[x] ", "[X] "];
    let after_check = checked.iter().find_map(|check| text.strip_prefix(check));
    Some(after_check.unwrap_or(text))
}
