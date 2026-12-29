use std::{
    collections::{HashMap, HashSet},
    sync::OnceLock,
};

use markdown::{Constructs, ParseOptions, mdast::Node};
use regex::{Captures, Regex};

const SCHEME: &str = "subspace-document:";
const IDENTIFIER: &str = r"[a-z][a-z0-9]{1,9}-doc-[1-9][0-9]{0,9}";

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct DocumentLink {
    pub identifier: String,
    pub revision: Option<u32>,
}

impl DocumentLink {
    /// Keep a pinned revision identifiable when cards for both versions are visible.
    pub fn label(&self) -> String {
        self.revision.map_or_else(
            || self.identifier.clone(),
            |revision| format!("{} · Rev {revision}", self.identifier),
        )
    }

    /// A document reference as it appears in prose or chat.
    pub fn parse(text: &str) -> Option<Self> {
        static FULL: OnceLock<Option<Regex>> = OnceLock::new();
        let pattern = FULL.get_or_init(|| {
            Regex::new(&format!(r"(?i)^({IDENTIFIER})(?:/([1-9][0-9]{{0,9}}))?$")).ok()
        });
        from_match(&pattern.as_ref()?.captures(text)?)
    }

    pub fn from_url(url: &str) -> Option<Self> {
        Self::parse(url.strip_prefix(SCHEME)?)
    }

    pub fn url(&self) -> String {
        let mut url = format!("{SCHEME}{}", self.identifier);
        if let Some(number) = self.revision {
            url.push('/');
            url.push_str(&number.to_string());
        }
        url
    }

    /// Consume a prose revision after a bare identifier in a single line.
    pub fn with_revision_suffix(mut self, text: &str) -> Option<(Self, usize)> {
        if self.revision.is_some() {
            return Some((self, 0));
        }
        static SUFFIX: OnceLock<Option<Regex>> = OnceLock::new();
        let pattern = SUFFIX.get_or_init(|| Regex::new(r"(?i)^[ \t]+revision[ \t]+([^\s]+)").ok());
        if let Some(found) = pattern.as_ref().and_then(|pattern| pattern.captures(text)) {
            let token = found.get(1)?;
            let digits = token.as_str().trim_end_matches([
                '.', ',', ':', ';', '!', '?', ')', ']', '}', '"', '\'', '*', '_', '~', '…',
            ]);
            if !digits.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            let number = digits.parse::<u32>().ok().filter(|number| *number != 0)?;
            self.revision = Some(number);
            return Some((self, token.start() + digits.len()));
        }
        Some((self, 0))
    }
}

fn from_match(found: &Captures<'_>) -> Option<DocumentLink> {
    let revision = match found.get(2) {
        Some(number) => Some(number.as_str().parse().ok()?),
        None => None,
    };
    Some(DocumentLink {
        identifier: found[1].to_ascii_uppercase(),
        revision,
    })
}

/// Links bare document references in Markdown, leaving existing links and
/// code alone. A named revision opens that revision directly.
pub fn link_markdown(markdown: &str) -> String {
    linked_markdown(markdown).0
}

/// Apply inline links and return the distinct document targets in reading order.
pub fn linked_markdown(markdown: &str) -> (String, Vec<DocumentLink>) {
    if !super::supports_references() {
        return (markdown.to_owned(), Vec::new());
    }
    if !markdown.to_ascii_lowercase().contains("-doc-") {
        return (markdown.to_owned(), Vec::new());
    }
    let Ok(tree) = markdown::to_mdast(markdown, &ParseOptions::gfm()) else {
        return (markdown.to_owned(), Vec::new());
    };
    let mut edits = Vec::new();
    let mut links = Vec::new();
    collect(&tree, markdown, &mut edits, &mut links);
    links.extend(edits.iter().map(|(start, _, link)| (*start, link.clone())));
    links.sort_by_key(|(start, _)| *start);
    let mut seen = std::collections::HashSet::new();
    let links = links
        .into_iter()
        .filter_map(|(_, link)| seen.insert(link.clone()).then_some(link))
        .collect();
    let mut result = markdown.to_owned();
    for (start, end, link) in edits.into_iter().rev() {
        let label = &markdown[start..end];
        result.replace_range(start..end, &format!("[{label}]({})", link.url()));
    }
    (result, links)
}

fn collect(
    node: &Node,
    markdown: &str,
    edits: &mut Vec<(usize, usize, DocumentLink)>,
    links: &mut Vec<(usize, DocumentLink)>,
) {
    match node {
        Node::Link(node) => {
            if let Some(link) = DocumentLink::from_url(&node.url) {
                links.push((
                    node.position
                        .as_ref()
                        .map_or(0, |position| position.start.offset),
                    link,
                ));
            }
        }
        Node::LinkReference(_) | Node::Image(_) | Node::ImageReference(_) => {}
        Node::Text(text) => {
            if let Some(position) = &text.position {
                let start = position.start.offset;
                let end = position.end.offset;
                if let Some(source) = markdown.get(start..end) {
                    collect_text(source, start, edits);
                }
            }
        }
        _ => {
            if let Some(children) = node.children() {
                for child in children {
                    collect(child, markdown, edits, links);
                }
            }
        }
    }
}

fn collect_text(source: &str, offset: usize, edits: &mut Vec<(usize, usize, DocumentLink)>) {
    static PROSE: OnceLock<Option<Regex>> = OnceLock::new();
    let Some(pattern) = PROSE.get_or_init(|| {
        Regex::new(&format!(r"(?i)\b({IDENTIFIER})(?:/([1-9][0-9]{{0,9}}))?\b")).ok()
    }) else {
        return;
    };
    for found in pattern.captures_iter(source) {
        let Some(span) = found.get(0) else { continue };
        if source[..span.start()].ends_with(['-', '/', '\\', '@'])
            || source[span.end()..].starts_with(['-', '/', '@'])
        {
            continue;
        }
        let rest = &source[span.end()..];
        if found.get(2).is_some()
            && rest
                .strip_prefix('.')
                .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
        {
            continue;
        }
        if let Some((link, suffix)) =
            from_match(&found).and_then(|link| link.with_revision_suffix(rest))
        {
            edits.push((offset + span.start(), offset + span.end() + suffix, link));
        }
    }
}

/// Managed image destinations in the Markdown, including reference-style images.
pub(super) fn managed_image_ids(content: &str) -> HashSet<String> {
    let source = ParseOptions {
        constructs: Constructs {
            html_flow: false,
            html_text: false,
            ..Constructs::gfm()
        },
        ..ParseOptions::gfm()
    };
    let Ok(tree) = markdown::to_mdast(content, &source) else {
        return HashSet::new();
    };
    let mut definitions = HashMap::new();
    let mut images = Vec::new();
    let mut references = Vec::new();
    let mut nodes = vec![&tree];
    while let Some(node) = nodes.pop() {
        match node {
            Node::Image(image) => images.push(image.url.as_str()),
            Node::ImageReference(image) => references.push(image.identifier.as_str()),
            Node::Definition(definition) => {
                definitions
                    .entry(definition.identifier.as_str())
                    .or_insert(definition.url.as_str());
            }
            _ => nodes.extend(node.children().into_iter().flatten().rev()),
        }
    }
    images.extend(
        references
            .into_iter()
            .filter_map(|id| definitions.get(id).copied()),
    );
    images
        .into_iter()
        .filter_map(managed_image_id)
        .map(str::to_owned)
        .collect()
}

fn managed_image_id(url: &str) -> Option<&str> {
    let id = [
        crate::media::MARKDOWN_MEDIA_PREFIX,
        crate::media::LEGACY_MARKDOWN_MEDIA_PREFIX,
        crate::media::ISSUE_IMAGE_PATH,
    ]
    .into_iter()
    .find_map(|prefix| url.strip_prefix(prefix))?;
    canonical_uuid(id)
}

/// A root-relative link to a shared document. Query parameters and headings
/// belong to the web page, never to the ID sent to the service.
pub fn shared_document_id(url: &str) -> Option<&str> {
    let target = url.strip_prefix("/documents/")?;
    canonical_uuid(target.split(['?', '#']).next()?)
}

fn canonical_uuid(id: &str) -> Option<&str> {
    let parsed = uuid::Uuid::parse_str(id).ok()?;
    (parsed.hyphenated().to_string() == id).then_some(id)
}

#[cfg(test)]
mod tests {
    use super::{
        DocumentLink, link_markdown, linked_markdown, managed_image_ids, shared_document_id,
    };

    #[test]
    fn only_root_relative_shared_document_links_name_a_page() {
        let id = "00000000-0000-4000-8000-000000000001";
        let path = format!("/documents/{id}");
        for suffix in ["", "#setup", "?view=page", "?view=page#setup"] {
            assert_eq!(shared_document_id(&format!("{path}{suffix}")), Some(id));
        }
        for other in [
            format!("https://example.com{path}"),
            format!("/{path}"),
            format!("{path}/more"),
            format!("/documents/../{id}"),
            "/documents/TST-DOC-1".to_owned(),
        ] {
            assert_eq!(shared_document_id(&other), None, "{other}");
        }
    }

    #[test]
    fn only_managed_image_destinations_are_used_as_document_evidence() {
        let inline = "00000000-0000-4000-8000-000000000001";
        let reference = "00000000-0000-4000-8000-000000000002";
        let file = "00000000-0000-4000-8000-000000000003";
        let content = format!(
            "![Screen](subspace-media:{inline})\n\n![Saved][r]\n\n[r]: nett-media:{reference}\n\n[File](nett-media:{file}) `![Code](nett-media:{file})` ![Invalid](nett-media:{inline}extra)"
        );
        assert_eq!(
            managed_image_ids(&content),
            [inline.to_owned(), reference.to_owned()].into()
        );
    }

    #[test]
    fn cards_follow_distinct_targets_in_prose_and_links_in_reading_order() {
        let text = "See [checklist](subspace-document:tst-doc-2/4), TST-DOC-3, TST-DOC-2 revision 4, TST-DOC-2 and `TST-DOC-5`.";
        let (markup, targets) = linked_markdown(text);
        assert!(markup.starts_with("See [checklist](subspace-document:tst-doc-2/4)"));
        let labels: Vec<_> = targets.iter().map(DocumentLink::label).collect();
        assert_eq!(labels, ["TST-DOC-2 · Rev 4", "TST-DOC-3", "TST-DOC-2"]);
    }

    #[test]
    fn links_bare_and_pinned_documents_without_rewriting_code_or_links() {
        let input = "See **TST-DOC-12 revision 5**, TST-DOC-3, `TST-DOC-4`, and [TST-DOC-5](https://example.test).";
        assert_eq!(
            link_markdown(input),
            "See **[TST-DOC-12 revision 5](subspace-document:TST-DOC-12/5)**, [TST-DOC-3](subspace-document:TST-DOC-3), `TST-DOC-4`, and [TST-DOC-5](https://example.test)."
        );
        assert_eq!(
            DocumentLink::from_url("subspace-document:tst-doc-12/5")
                .unwrap()
                .revision,
            Some(5)
        );
        assert!(DocumentLink::from_url("subspace-document:TST-DOC-12/0").is_none());
    }

    #[test]
    fn invalid_revision_numbers_do_not_open_another_revision() {
        let source = "TST-DOC-2 revision 0, TST-DOC-2 revision 5.1, TST-DOC-2/5.1. TST-DOC-2 revision .5 and TST-DOC-2 revision 5e2.";
        assert_eq!(link_markdown(source), source);
    }
}
