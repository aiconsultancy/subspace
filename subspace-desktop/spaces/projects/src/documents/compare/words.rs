//! Splits a block's text into the pieces a comparison may mark. Marks inside
//! code, a link or emphasis would break it, so each of those is one piece.

/// The pieces of `text`, which together are `text` again.
pub(super) fn split(text: &str) -> Vec<&str> {
    let mut pieces = Vec::new();
    let mut rest = text;
    while let Some(first) = rest.chars().next() {
        let (piece, after) = rest.split_at(length(rest, first));
        pieces.push(piece);
        rest = after;
    }
    pieces
}

/// What two pieces are compared by. Where a paragraph's lines break is no
/// change to it.
pub(super) fn key(piece: &str) -> &str {
    if piece.trim().is_empty() { " " } else { piece }
}

/// How many of the pieces are more than space and punctuation.
pub(super) fn count(pieces: &[&str]) -> usize {
    let is_word = |piece: &&&str| piece.contains(char::is_alphanumeric);
    pieces.iter().filter(is_word).count()
}

fn length(text: &str, first: char) -> usize {
    if first.is_whitespace() {
        return run(text, char::is_whitespace);
    }
    if text.starts_with("https://") || text.starts_with("http://") {
        return run(text, |c| !c.is_whitespace());
    }
    let whole = match first {
        '`' | '$' | '*' | '_' | '~' => delimited(text, first),
        '[' => link(text),
        '!' if text[1..].starts_with('[') => link(&text[1..]).map(|link| link + 1),
        '<' => text.find('>').map(|end| end + 1),
        '\\' => text[1..].chars().next().map(|c| 1 + c.len_utf8()),
        _ => None,
    };
    whole.unwrap_or_else(|| {
        let word = run(text, |c| c.is_alphanumeric() || c == '_');
        word.max(first.len_utf8())
    })
}

fn run(text: &str, holds: impl Fn(char) -> bool) -> usize {
    text.find(|c| !holds(c)).unwrap_or(text.len())
}

/// Up to the marks that close the ones it starts with. Marks followed by a
/// space open nothing, other than for code.
fn delimited(text: &str, mark: char) -> Option<usize> {
    let opening = run(text, |c| c == mark);
    let (marks, inner) = text.split_at(opening);
    if mark != '`' && inner.starts_with(char::is_whitespace) {
        return None;
    }
    let mut from = 0;
    loop {
        let at = from + inner[from..].find(marks)?;
        let closing = run(&inner[at..], |c| c == mark);
        if closing == opening && at > 0 {
            return Some(opening + at + closing);
        }
        from = at + closing;
    }
}

/// A link's text in brackets, with the address or name after it.
fn link(text: &str) -> Option<usize> {
    let label = nested(text, '[', ']')?;
    let after = &text[label..];
    let target = nested(after, '(', ')').or_else(|| nested(after, '[', ']'));
    Some(label + target.unwrap_or_default())
}

fn nested(text: &str, open: char, close: char) -> Option<usize> {
    if !text.starts_with(open) {
        return None;
    }
    let mut depth = 0_usize;
    for (at, c) in text.char_indices() {
        if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return Some(at + close.len_utf8());
            }
        }
    }
    None
}
