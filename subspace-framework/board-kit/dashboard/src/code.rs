//! Syntax colours for code from GPUI Kit's active highlight theme.
//! The GitHub diff view uses it.

use std::ops::Range;

use gpui_kit::HighlightStyle;
use gpui_kit::base::input::HighlightStyleResolver;
use gpui_kit::component::Rope;
use gpui_kit::component::highlighter::SyntaxHighlighter;

/// Style runs of one displayed line, byte ranges in its text.
pub type Runs = Vec<(Range<usize>, HighlightStyle)>;

/// The grammar for a path, by its extension or name; `None` for plain text.
pub fn language(path: &str) -> Option<&'static str> {
    let name = path.rsplit('/').next().unwrap_or(path);
    if name.eq_ignore_ascii_case("makefile") || name.eq_ignore_ascii_case("dockerfile") {
        return None;
    }
    let (_, extension) = name.rsplit_once('.')?;
    Some(match extension.to_ascii_lowercase().as_str() {
        "rs" => "rust",
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" | "jsx" => "javascript",
        "py" | "pyi" => "python",
        "go" => "go",
        "sh" | "bash" | "zsh" => "bash",
        "yml" | "yaml" => "yaml",
        "toml" => "toml",
        "json" | "jsonc" => "json",
        "cs" => "csharp",
        "css" | "scss" => "css",
        "html" | "htm" => "html",
        "md" | "markdown" => "markdown",
        _ => return None,
    })
}

/// Style runs per line of `texts`, parsed as one text.
// qual:api
pub fn line_runs(
    language: &str,
    texts: &[String],
    theme: &dyn HighlightStyleResolver,
) -> Vec<Runs> {
    let text = texts.join("\n");
    let rope = Rope::from_str(&text);
    let mut highlighter = SyntaxHighlighter::new(language);
    highlighter.update(None, &rope, None);
    let styles = highlighter.styles(&(0..text.len()), theme);
    split_styles_by_line(texts, &styles)
}

fn split_styles_by_line(texts: &[String], styles: &[(Range<usize>, HighlightStyle)]) -> Vec<Runs> {
    let ordered = sort_styles_if_needed(styles);
    split_sorted_styles(texts, &ordered)
}

fn sort_styles_if_needed(
    styles: &[(Range<usize>, HighlightStyle)],
) -> std::borrow::Cow<'_, [(Range<usize>, HighlightStyle)]> {
    if styles
        .windows(2)
        .all(|pair| pair[0].0.start <= pair[1].0.start)
    {
        return std::borrow::Cow::Borrowed(styles);
    }
    let mut copy = styles.to_vec();
    copy.sort_by_key(|(range, _)| range.start);
    std::borrow::Cow::Owned(copy)
}

fn split_sorted_styles(texts: &[String], sorted: &[(Range<usize>, HighlightStyle)]) -> Vec<Runs> {
    let mut out = Vec::with_capacity(texts.len());
    let mut start = 0usize;
    let mut span_idx = 0usize;
    for line in texts {
        let end = start + line.len();
        while span_idx < sorted.len() && sorted[span_idx].0.end <= start {
            span_idx += 1;
        }
        let runs = sorted[span_idx..]
            .iter()
            .take_while(|(range, _)| range.start < end)
            .filter(|(range, style)| range.end > start && style.color.is_some())
            .filter_map(|(range, style)| {
                let clipped = range.start.max(start) - start..range.end.min(end) - start;
                (!clipped.is_empty()).then_some((clipped, *style))
            })
            .collect();
        out.push(runs);
        start = end + 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{language, line_runs, split_styles_by_line};
    use gpui_kit::component::highlighter::HighlightTheme;
    use gpui_kit::{HighlightStyle, hsla};
    use std::ops::Range;

    fn naive_split(
        texts: &[String],
        styles: &[(Range<usize>, HighlightStyle)],
    ) -> Vec<super::Runs> {
        let mut out = Vec::with_capacity(texts.len());
        let mut start = 0usize;
        for line in texts {
            let end = start + line.len();
            let runs = styles
                .iter()
                .filter(|(range, style)| {
                    range.start < end && range.end > start && style.color.is_some()
                })
                .map(|(range, style)| {
                    (
                        range.start.max(start) - start..range.end.min(end) - start,
                        *style,
                    )
                })
                .filter(|(range, _)| !range.is_empty())
                .collect();
            out.push(runs);
            start = end + 1;
        }
        out
    }

    fn coloured(hue: f32) -> HighlightStyle {
        HighlightStyle::color(hsla(hue, 0.7, 0.5, 1.0))
    }

    #[test]
    fn split_styles_matches_naive_on_multiline_adjacent_and_empty_lines() {
        let texts = vec![
            "/* start".to_string(),
            "".to_string(),
            "middle */ let x = 1;".to_string(),
            "fn f() {}".to_string(),
        ];
        // Line offsets:
        // 0: 0..8   ("/* start")
        // 1: 9..9   ("")
        // 2: 10..30 ("middle */ let x = 1;")
        // 3: 31..41 ("fn f() {}")
        let styles = vec![
            (0..19, coloured(0.3)),              // multi-line comment across empty line
            (20..23, coloured(0.6)),             // "let"
            (23..25, HighlightStyle::default()), // uncoloured span
            (25..26, coloured(0.1)),             // adjacent token
            (31..33, coloured(0.6)),             // "fn"
            (33..35, coloured(0.8)),             // adjacent on last line
        ];
        assert_eq!(
            split_styles_by_line(&texts, &styles),
            naive_split(&texts, &styles)
        );
    }

    #[test]
    fn split_styles_handles_unsorted_and_overlapping_spans() {
        let texts = vec!["abcdef".to_string(), "ghijkl".to_string()];
        let sorted_styles = vec![
            (0..13, coloured(0.2)),
            (2..4, coloured(0.5)),
            (8..11, coloured(0.9)),
        ];
        let unsorted_styles = vec![
            (8..11, coloured(0.9)),
            (0..13, coloured(0.2)),
            (2..4, coloured(0.5)),
        ];
        assert_eq!(
            split_styles_by_line(&texts, &unsorted_styles),
            naive_split(&texts, &sorted_styles)
        );
    }

    #[test]
    fn languages_come_from_the_extension() {
        assert_eq!(language("src/main.rs"), Some("rust"));
        assert_eq!(language("a/b.test.TSX"), Some("tsx"));
        assert_eq!(language(".github/workflows/ci.yml"), Some("yaml"));
        assert_eq!(language("Makefile"), None);
        assert_eq!(language("README"), None);
    }

    #[test]
    fn rust_keywords_get_a_colour() {
        let runs = line_runs(
            "rust",
            &["fn main() {}".to_string(), "let x = 1;".to_string()],
            &*HighlightTheme::default_dark(),
        );
        assert_eq!(runs.len(), 2);
        assert!(
            runs[0].iter().any(|(range, _)| *range == (0..2)),
            "{:?}",
            runs[0]
        );
    }

    #[test]
    fn keyword_colours_follow_the_selected_palette() {
        let texts = ["fn main() {}".to_string()];
        let dark = line_runs("rust", &texts, &*HighlightTheme::default_dark());
        let light = line_runs("rust", &texts, &*HighlightTheme::default_light());
        let keyword = |runs: &Vec<super::Runs>| {
            runs[0]
                .iter()
                .find(|(range, _)| *range == (0..2))
                .unwrap()
                .1
        };
        assert_ne!(keyword(&dark).color, keyword(&light).color);
        assert_eq!(
            dark[0].iter().map(|(range, _)| range).collect::<Vec<_>>(),
            light[0].iter().map(|(range, _)| range).collect::<Vec<_>>()
        );
    }
}
