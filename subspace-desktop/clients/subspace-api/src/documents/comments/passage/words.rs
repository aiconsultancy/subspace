//! The words of a passage, without their markup.

use std::ops::Range;

use markdown::{ParseOptions, mdast::Node, to_mdast};

use super::DocumentPassage;

impl DocumentPassage {
    /// Its words on one line. A quote can begin or end inside bold text, so it
    /// is read with the rest of its paragraph, as far as the passage has it.
    // qual:api — for the Projects Space document views.
    pub fn words(&self) -> String {
        let above = self.before.rsplit("\n\n").next().unwrap_or_default();
        let below = self.after.split("\n\n").next().unwrap_or_default();
        let source = [above, &self.quote, below].concat();
        let quote = above.len()..above.len() + self.quote.len();
        let mut words = String::new();
        if let Ok(tree) = to_mdast(&source, &ParseOptions::gfm()) {
            collect(&tree, &source, &quote, &mut words);
        }
        let shown = if words.trim().is_empty() {
            &self.quote
        } else {
            &words
        };
        shown.split_whitespace().collect::<Vec<_>>().join(" ")
    }
}

/// Adds the text in `node` that `quote` holds.
fn collect(node: &Node, source: &str, quote: &Range<usize>, words: &mut String) {
    let text = match node {
        Node::Text(text) => &text.value,
        Node::InlineCode(code) => &code.value,
        Node::Code(code) => &code.value,
        Node::Image(image) => &image.alt,
        Node::Break(_) => return words.push(' '),
        _ => {
            for child in node.children().into_iter().flatten() {
                collect(child, source, quote, words);
            }
            if let Node::Paragraph(_) | Node::Heading(_) | Node::TableCell(_) = node {
                words.push(' ');
            }
            return;
        }
    };
    let Some(position) = node.position() else {
        return;
    };
    let place = position.start.offset..position.end.offset;
    if place.end <= quote.start || quote.end <= place.start {
        return;
    }
    // Text with an escape in it is not in the source as it shows.
    let shown = source[place.clone()].find(text).and_then(|at| {
        let start = place.start + at;
        let from = quote.start.saturating_sub(start);
        let to = quote.end.saturating_sub(start).min(text.len());
        text.get(from..to)
    });
    let selected = place.start.max(quote.start)..place.end.min(quote.end);
    let fallback = if selected == place {
        text
    } else {
        &source[selected]
    };
    words.push_str(shown.unwrap_or(fallback));
    if let Node::Code(_) = node {
        words.push(' ');
    }
}
