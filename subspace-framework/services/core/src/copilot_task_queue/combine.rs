//! One prompt from several queued prompts for the same repository: a short
//! shared goal and done condition, then one section per item. A section that
//! an earlier item already holds word for word is named, not repeated.

use std::collections::HashMap;
use std::fmt;

use super::QueuedPrompt;

/// Sections shorter than this, in UTF-16 code units, are repeated rather
/// than replaced by a pointer: the pointer would save next to nothing.
const MIN_SHARED_UTF16: usize = 200;
/// The deepest Markdown heading.
const MAX_HEADING: usize = 6;

/// The prompt a batch becomes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Combined {
    pub repo: String,
    pub prompt: String,
    /// The prompt's length in UTF-16 code units.
    pub chars: usize,
    /// How many repeated sections became a pointer to an earlier item.
    pub shared: usize,
}

/// Why a batch cannot become one prompt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CombineError {
    Empty,
    /// One task works in one repository. These are the repositories the
    /// selection spans.
    MixedRepositories(Vec<String>),
    TooLong {
        chars: usize,
        limit: usize,
    },
}

impl fmt::Display for CombineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => f.write_str("Select at least one queued prompt."),
            Self::MixedRepositories(repos) => write!(
                f,
                "One task works in one repository. The selection spans {}. Select items from one repository.",
                repos.join(", ")
            ),
            Self::TooLong { chars, limit } => write!(
                f,
                "The combined prompt is {chars} characters; a task takes at most {limit}. Select fewer items, or send them as smaller batches."
            ),
        }
    }
}

impl std::error::Error for CombineError {}

/// Combines `items`, in their order, into one prompt for one task, no longer
/// than `limit` UTF-16 code units. A single prompt needs no batch wrapper.
// qual:api - the Copilot Agents Space combines a selection before it sends it.
pub fn combine(items: &[QueuedPrompt], limit: usize) -> Result<Combined, CombineError> {
    let first = items.first().ok_or(CombineError::Empty)?;
    if items.len() == 1 {
        return finish(first.repo.clone(), first.prompt.clone(), 0, limit);
    }
    let repos = repositories(items);
    if repos.len() > 1 {
        return Err(CombineError::MixedRepositories(repos));
    }
    let mut shared = 0;
    let mut seen = HashMap::new();
    let mut prompt = preamble(items, &first.repo);
    for (index, item) in items.iter().enumerate() {
        let (body, repeated) = item_body(item, index + 1, &mut seen);
        shared += repeated;
        prompt.push_str(&format!(
            "\n\n# Item {} of {}: {}\n\n{}",
            index + 1,
            items.len(),
            label(item),
            body.trim_end()
        ));
    }
    prompt.push('\n');
    finish(first.repo.clone(), prompt, shared, limit)
}

fn finish(
    repo: String,
    prompt: String,
    shared: usize,
    limit: usize,
) -> Result<Combined, CombineError> {
    let chars = prompt.encode_utf16().count();
    if chars > limit {
        return Err(CombineError::TooLong { chars, limit });
    }
    Ok(Combined {
        repo,
        prompt,
        chars,
        shared,
    })
}

/// The distinct repositories, ignoring case, in first-seen order.
fn repositories(items: &[QueuedPrompt]) -> Vec<String> {
    let mut repos: Vec<String> = Vec::new();
    for item in items {
        if !repos
            .iter()
            .any(|repo| repo.eq_ignore_ascii_case(&item.repo))
        {
            repos.push(item.repo.clone());
        }
    }
    repos
}

fn label(item: &QueuedPrompt) -> String {
    format!("{} · {}", item.source, item.title)
}

/// The title, the shared goal and done condition, and the item list.
fn preamble(items: &[QueuedPrompt], repo: &str) -> String {
    let count = items.len();
    let list: String = items
        .iter()
        .enumerate()
        .map(|(index, item)| format!("{}. {}\n", index + 1, label(item)))
        .collect();
    format!(
        "# Copilot task: {count} queued items in {repo}\n\n\
         ## Goal\n\n\
         Complete each item below in {repo}, as one task. Each item keeps its own goal, scope, authority and report; follow them for that item. When two items hold the same section word for word, the later item names the earlier one instead of repeating it.\n\n\
         The work is done when each item has a verified outcome or a stated blocker, and one report covers every item in order.\n\n\
         ## Items\n\n{list}"
    )
    .trim_end()
    .to_owned()
}

/// The item's prompt with its headings one level deeper, so they sit under
/// the item's own heading. Returns the text and how many sections became a
/// pointer to an earlier item.
fn item_body(
    item: &QueuedPrompt,
    number: usize,
    seen: &mut HashMap<String, usize>,
) -> (String, usize) {
    let mut out = String::new();
    let mut repeated = 0;
    for section in sections(&item.prompt) {
        let key = section.text();
        let earlier = seen.get(&key).copied();
        match (&section.heading, earlier) {
            (Some(heading), Some(first))
                if first != number && section.body.encode_utf16().count() >= MIN_SHARED_UTF16 =>
            {
                out.push_str(&demote(heading));
                out.push_str(&format!("\n\nSame as this section in item {first}.\n\n"));
                repeated += 1;
            }
            _ => {
                seen.entry(key).or_insert(number);
                if let Some(heading) = &section.heading {
                    out.push_str(&demote(heading));
                    out.push('\n');
                }
                out.push_str(&section.body);
            }
        }
    }
    (out, repeated)
}

/// A heading line and the text up to the next heading of any level.
struct Section {
    heading: Option<String>,
    body: String,
}

impl Section {
    fn text(&self) -> String {
        format!(
            "{}\n{}",
            self.heading.as_deref().unwrap_or_default(),
            self.body.trim()
        )
    }
}

/// Splits Markdown at its ATX headings, outside fenced code.
fn sections(text: &str) -> Vec<Section> {
    let mut sections = vec![Section {
        heading: None,
        body: String::new(),
    }];
    let mut fence: Option<&str> = None;
    for line in text.split_inclusive('\n') {
        let trimmed = line.trim_start();
        if let Some(marker) = fence {
            if trimmed.starts_with(marker) {
                fence = None;
            }
        } else if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fence = Some(&trimmed[..3]);
        } else if heading_level(line).is_some() {
            sections.push(Section {
                heading: Some(line.trim_end().to_owned()),
                body: String::new(),
            });
            continue;
        }
        if let Some(section) = sections.last_mut() {
            section.body.push_str(line);
        }
    }
    sections.retain(|section| section.heading.is_some() || !section.body.trim().is_empty());
    sections
}

/// The level of an ATX heading line: one to six `#` at the start of the
/// line, then a space or the end of the line.
fn heading_level(line: &str) -> Option<usize> {
    let hashes = line.chars().take_while(|c| *c == '#').count();
    let rest = &line[hashes..];
    ((1..=MAX_HEADING).contains(&hashes) && (rest.trim().is_empty() || rest.starts_with(' ')))
        .then_some(hashes)
}

/// The heading one level deeper, at most level six.
fn demote(heading: &str) -> String {
    match heading_level(heading) {
        Some(level) if level < MAX_HEADING => format!("#{heading}"),
        _ => heading.to_owned(),
    }
}
