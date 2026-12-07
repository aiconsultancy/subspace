// Modified by the Subspace project. See the bundled editor README for details.

//! `markdown::parse` output (`BlockNode`) into the editor model.

use std::collections::HashMap;
use std::iter::Peekable;
use std::ops::Range;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use gpui::SharedString;
use markdown::{ParseOptions, mdast::Node};

use super::{
    document::{AtomData, BlockContent, EditorDocument},
    inline::{InlineAtom, InlineText},
    kind::BlockKindData,
    step::DetachedBlock,
    transaction::TransactionBuilder,
};
use gpui_kit::base::text::{
    MarkdownExtensions, MarkdownNode,
    editor_host::{BlockNode, InlineNode, LinkMark, Paragraph, TextMark, parse_markdown},
};

pub(crate) fn parse_document(
    source: &str,
    extensions: Arc<MarkdownExtensions>,
) -> Result<EditorDocument, SharedString> {
    let (parsed, exterior_start) = parse_editor_blocks(source, extensions.clone())?;
    let mut doc = EditorDocument::empty(extensions);
    let root = doc.root;
    // Drop the placeholder paragraph of the empty document.
    doc.detach(root, 0);
    let mut defs = Defs::new();
    collect_definitions(&parsed, &mut defs);
    let mut blocks = Vec::new();
    for node in parsed.iter() {
        import_block(node, &defs, &mut blocks);
    }
    for (ix, block) in blocks.into_iter().enumerate() {
        doc.attach(root, ix, block);
    }
    // Same structural rules as after every transaction (empty list items
    // get a paragraph, an empty document gets one leaf). The steps of this
    // pass are not history.
    let mut tx = TransactionBuilder::new(&mut doc);
    tx.normalize()
        .map_err(|e| SharedString::from(format!("{e:?}")))?;
    drop(tx);
    doc.structure_dirty = true;
    doc.refresh_order();
    // Markdown parsers omit final blank paragraphs. Reconstruct that editable
    // boundary as real document nodes, never a mutable raw-source shadow.
    // Primary AST spans distinguish exterior footer trivia from line endings
    // owned by an unterminated code fence/body.
    let exterior = source.get(exterior_start..).unwrap_or_default();
    let trimmed_spaces = exterior.trim_end_matches([' ', '\t']);
    let stripped = trimmed_spaces.trim_end_matches(['\r', '\n']);
    let line_ends = &trimmed_spaces[stripped.len()..];
    let ending_count = if line_ends.contains('\n') {
        line_ends.bytes().filter(|b| *b == b'\n').count()
    } else {
        line_ends.len()
    };
    for _ in 0..ending_count.div_ceil(2) {
        let index = doc.children(root).len();
        doc.attach(
            root,
            index,
            DetachedBlock::leaf(
                BlockKindData::Paragraph,
                BlockContent::Inline(InlineText::default()),
            ),
        );
    }
    doc.refresh_order();

    // CommonMark ignores terminal paragraph spaces, but in a live editing
    // buffer they separate the next typed/dictated word. Restore that trivia
    // into the document, not a second mutable source buffer. Code retains its
    // exact own body and must not inherit trivia after its closing fence.
    let trimmed = source.trim_end_matches([' ', '\t']);
    let mut tail = &source[trimmed.len()..];
    let last = *doc.leaves().last().unwrap();
    if (matches!(doc.kind(last), Some(BlockKindData::Heading { .. }))
        || doc.index_in_parent(last).is_some_and(|(parent, _)| {
            matches!(doc.kind(parent), Some(BlockKindData::ListItem { .. }))
        }))
        && doc.inline(last).is_some_and(|inline| inline.is_empty())
    {
        // One space is the empty heading's structural marker separator.
        tail = tail.strip_prefix(' ').unwrap_or(tail);
    }
    if !tail.is_empty()
        && let Some(entry) = doc.get_mut(last)
        && let BlockContent::Inline(inline) = &mut entry.content
    {
        inline.push(InlineText::plain(tail, TextMark::default()));
    }
    doc.revision = 0;
    Ok(doc)
}

/// Keep footnote definitions at their source positions, including when
/// GPUI Base extracts them before it invokes the editor's block plugins.
pub(crate) fn parse_editor_blocks(
    source: &str,
    extensions: Arc<MarkdownExtensions>,
) -> Result<(Vec<BlockNode>, usize), SharedString> {
    let ast = source_ast(source, &extensions);
    let mut blocks = parse_source_blocks(source, extensions.as_ref(), ast.as_ref())?;
    let mut end = blocks
        .last()
        .and_then(BlockNode::span)
        .map_or(0, |span| span.end);
    if let Some(ast) = ast.as_ref() {
        let mut footnotes = Vec::new();
        collect_footnotes(ast, &mut footnotes);
        if let Some(last) = footnotes.last() {
            end = end.max(last.end);
            restore_footnotes(
                &mut blocks,
                source,
                source.len(),
                &mut footnotes.into_iter().peekable(),
            );
        }
    }
    Ok((blocks, end))
}

fn source_ast(source: &str, extensions: &Arc<MarkdownExtensions>) -> Option<Node> {
    if !source.contains("[^") && !source.contains('<') {
        return None;
    }
    // Published GPUI Base keeps these extension flags private. Determine
    // them from syntax whose top-level shape depends on each flag, before
    // using the source AST to recover definitions removed by GPUI's renderer.
    let mut options = ParseOptions::gfm();
    let mdx = parse_markdown("{", extensions.clone()).is_err();
    let html = !mdx
        && parse_markdown("<!-- probe\n\nbody -->", extensions.clone())
            .is_ok_and(|blocks| blocks.len() == 1);
    options.constructs.frontmatter = parse_markdown("---\nprobe: true\n---", extensions.clone())
        .is_ok_and(|blocks| blocks.len() == 1);
    options.constructs.html_flow = html;
    options.constructs.html_text = html;
    options.constructs.mdx_expression_flow = mdx;
    options.constructs.mdx_expression_text = mdx;
    options.constructs.mdx_jsx_flow = mdx;
    options.constructs.mdx_jsx_text = mdx;
    options.constructs.math_flow = true;
    options.constructs.math_text = true;
    markdown::to_mdast(source, &options).ok()
}

fn parse_source_blocks(
    source: &str,
    extensions: &MarkdownExtensions,
    ast: Option<&Node>,
) -> Result<Vec<BlockNode>, SharedString> {
    let mut tags = Vec::new();
    if let Some(ast) = ast {
        collect_html_tags(ast, &mut tags);
    }
    if !tags.is_empty() {
        let mut masked = source.to_owned();
        for tag in &tags {
            masked.replace_range(tag.offset..tag.offset + 1, "z");
        }
        let html = Arc::new(OriginalHtml {
            source: source.into(),
            tags,
        });
        let parsers = source_atoms(
            extensions.clone(),
            Some(SourceText::OriginalHtml(html.clone())),
        );
        let parsed = parse_markdown(&masked, Arc::new(parsers));
        // With raw HTML disabled, or with a custom parser that claims these
        // nodes first, the placeholders may never reach the source plugin.
        // Parse the original input in those cases to preserve its configured semantics.
        if let Ok(blocks) = parsed
            && html
                .tags
                .iter()
                .all(|tag| tag.restored.load(Ordering::Relaxed))
        {
            return Ok(blocks);
        }
    }
    let parsers = source_atoms(extensions.clone(), Some(SourceText::Current));
    parse_markdown(source, Arc::new(parsers))
}

// The display parser groups these tags into styled runs before calling its
// plugins. An unrecognised tag name reaches the source plugin, which restores
// its original bytes. Changing one ASCII byte keeps every AST offset valid.
fn collect_html_tags(node: &Node, tags: &mut Vec<HtmlTag>) {
    // Footnote definitions are restored from their own original source span.
    if matches!(node, Node::FootnoteDefinition(_)) {
        return;
    }
    if let Node::Html(html) = node
        && let Some(opening) = html.value.strip_prefix('<')
        && let Some(pos) = &html.position
    {
        let name = opening.trim_start_matches('/');
        let end = name.find(|ch: char| !ch.is_ascii_alphanumeric() && ch != '-');
        let name = name[..end.unwrap_or(name.len())].to_ascii_lowercase();
        if matches!(
            name.as_str(),
            "a" | "code" | "ins" | "kbd" | "samp" | "sub" | "sup" | "tt" | "var"
        ) {
            tags.push(HtmlTag {
                offset: pos.start.offset + 1 + usize::from(opening.starts_with('/')),
                restored: AtomicBool::new(false),
            });
        }
    }
    if let Some(children) = node.children() {
        for child in children {
            collect_html_tags(child, tags);
        }
    }
}

struct HtmlTag {
    offset: usize,
    restored: AtomicBool,
}

struct OriginalHtml {
    source: Arc<str>,
    tags: Vec<HtmlTag>,
}

impl OriginalHtml {
    fn original_source(&self, span: Range<usize>) -> Option<&str> {
        let source = self.source.get(span.clone())?;
        let start = self.tags.partition_point(|tag| tag.offset < span.start);
        for tag in self.tags[start..]
            .iter()
            .take_while(|tag| tag.offset < span.end)
        {
            tag.restored.store(true, Ordering::Relaxed);
        }
        Some(source)
    }
}

#[derive(Clone)]
enum SourceText {
    Current,
    OriginalHtml(Arc<OriginalHtml>),
}

fn collect_footnotes(node: &Node, footnotes: &mut Vec<Range<usize>>) {
    if let Node::FootnoteDefinition(definition) = node {
        if let Some(pos) = &definition.position {
            footnotes.push(pos.start.offset..pos.end.offset);
        }
    } else if let Some(children) = node.children() {
        for child in children {
            collect_footnotes(child, footnotes);
        }
    }
}

fn restore_footnotes(
    blocks: &mut Vec<BlockNode>,
    source: &str,
    end: usize,
    footnotes: &mut Peekable<impl Iterator<Item = Range<usize>>>,
) {
    if footnotes.peek().is_none_or(|span| span.start >= end) {
        return;
    }
    let mut restored = Vec::with_capacity(blocks.len());
    for mut block in std::mem::take(blocks) {
        if let Some(span) = block.span() {
            append_footnotes(&mut restored, source, span.start, footnotes);
            match &mut block {
                BlockNode::Root { children, .. }
                | BlockNode::Blockquote { children, .. }
                | BlockNode::List { children, .. }
                | BlockNode::ListItem { children, .. } => {
                    restore_footnotes(children, source, span.end, footnotes);
                }
                // A patched parser already passes these definitions to the
                // block plugin. Leave any source already owned by a block alone.
                _ => while footnotes.next_if(|note| note.start < span.end).is_some() {},
            }
        }
        restored.push(block);
    }
    append_footnotes(&mut restored, source, end, footnotes);
    *blocks = restored;
}

fn append_footnotes(
    blocks: &mut Vec<BlockNode>,
    source: &str,
    before: usize,
    footnotes: &mut Peekable<impl Iterator<Item = Range<usize>>>,
) {
    while let Some(span) = footnotes.next_if(|span| span.start < before) {
        let markdown = block_source(source, span.start, &source[span]);
        blocks.push(BlockNode::Custom {
            node: MarkdownNode::new("editor-source-block", ())
                .text(markdown.clone())
                .markdown(markdown),
            state: Default::default(),
        });
    }
}

fn block_source(source: &str, start: usize, block: &str) -> String {
    // The span starts after the first container marker. Strip matching
    // continuation prefixes so the serializer can add the containers once.
    let line_start = source[..start].rfind('\n').map_or(0, |ix| ix + 1);
    let continuation: String = source[line_start..start]
        .chars()
        .map(|ch| if ch == '>' { '>' } else { ' ' })
        .collect();
    block
        .trim_end_matches(['\r', '\n'])
        .split('\n')
        .enumerate()
        .map(|(ix, line)| {
            if ix == 0 || continuation.is_empty() {
                line
            } else if line.trim_end() == continuation.trim_end() {
                ""
            } else {
                line.strip_prefix(&continuation).unwrap_or(line)
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn leaf(kind: BlockKindData, content: BlockContent) -> DetachedBlock {
    DetachedBlock::leaf(kind, content)
}

fn import_children(nodes: &[BlockNode], defs: &Defs) -> Vec<DetachedBlock> {
    let mut out = Vec::new();
    for node in nodes {
        import_block(node, defs, &mut out);
    }
    out
}

pub(crate) fn import_block(node: &BlockNode, defs: &Defs, out: &mut Vec<DetachedBlock>) {
    let block = match node {
        // An HTML container: splice its children in place.
        BlockNode::Root { children, .. } => {
            for child in children {
                import_block(child, defs, out);
            }
            return;
        }
        BlockNode::Paragraph(paragraph) => leaf(
            BlockKindData::Paragraph,
            BlockContent::Inline(import_inline(paragraph, defs)),
        ),
        BlockNode::Heading {
            level, children, ..
        } => leaf(
            BlockKindData::Heading { level: *level },
            BlockContent::Inline(import_inline(children, defs)),
        ),
        BlockNode::Blockquote { children, .. } => {
            DetachedBlock::container(BlockKindData::Blockquote, import_children(children, defs))
        }
        BlockNode::List {
            children,
            ordered,
            start,
            ..
        } => DetachedBlock::container(
            BlockKindData::List {
                ordered: *ordered,
                start: *start,
            },
            import_children(children, defs),
        ),
        BlockNode::ListItem {
            children,
            spread,
            checked,
            ..
        } => {
            let mut children = import_children(children, defs);
            // A parsed bare marker is an editable empty item, not an empty
            // container to prune during normalization.
            if children.is_empty() {
                children.push(DetachedBlock::paragraph(InlineText::new()));
            }
            DetachedBlock::container(
                BlockKindData::ListItem {
                    checked: *checked,
                    spread: *spread,
                },
                children,
            )
        }
        BlockNode::CodeBlock(code) => {
            let text = code.code().to_string();
            leaf(
                BlockKindData::CodeBlock {
                    lang: code.lang(),
                    meta: code.meta(),
                },
                BlockContent::Plain(text),
            )
        }
        BlockNode::Custom { node, .. } => leaf(
            BlockKindData::Custom,
            BlockContent::Atom(AtomData::Custom(node.clone())),
        ),
        BlockNode::Table(table) => {
            let rows = table
                .rows()
                .map(|row| {
                    DetachedBlock::container(
                        BlockKindData::TableRow,
                        row.map(|cell| {
                            leaf(
                                BlockKindData::TableCell,
                                BlockContent::Inline(import_inline(cell, defs)),
                            )
                        })
                        .collect(),
                    )
                })
                .collect();
            DetachedBlock::container(
                BlockKindData::Table {
                    aligns: table.column_aligns().to_vec(),
                },
                rows,
            )
        }
        BlockNode::Break { html, .. } => leaf(
            BlockKindData::Break { html: *html },
            BlockContent::Atom(AtomData::None),
        ),
        BlockNode::HorizontalRule { .. } => leaf(
            BlockKindData::HorizontalRule,
            BlockContent::Atom(AtomData::None),
        ),
        BlockNode::Definition {
            identifier,
            url,
            title,
            ..
        } => leaf(
            BlockKindData::Definition {
                identifier: identifier.clone(),
                url: url.clone(),
                title: title.clone(),
            },
            BlockContent::Atom(AtomData::None),
        ),
        BlockNode::Unknown | _ => leaf(BlockKindData::Unknown, BlockContent::Atom(AtomData::None)),
    };
    out.push(block);
}

/// Convert a paragraph's inline nodes into normalized runs. `InlineNode.marks`
/// may overlap (`**b*c*d**` gives bold 0..3 and italic 1..2), so split at
/// every boundary and merge the marks covering each piece.
///
/// Reference links (`[text][id]`) arrive with an empty url and an
/// identifier; they are resolved against the document's definitions so the
/// canonical output is an inline link. Unresolved references (and footnote
/// links) lose their link mark: documented lossiness.
pub(crate) fn import_inline(paragraph: &Paragraph, defs: &Defs) -> InlineText {
    let mut out = InlineText::new();
    for node in paragraph.children() {
        out.push(import_inline_node(node));
    }
    let len = out.len();
    out.map_marks(0..len, |mark| match &mark.link {
        Some(link) if link.url.is_empty() => {
            let link = link
                .identifier
                .as_ref()
                .and_then(|id| defs.get(&SharedString::from(id.to_lowercase())))
                .map(|(url, title)| LinkMark {
                    url: url.clone(),
                    identifier: None,
                    title: title.clone(),
                });
            TextMark {
                link,
                ..mark.clone()
            }
        }
        _ => mark.clone(),
    });
    out
}

pub(crate) type Defs = HashMap<SharedString, (SharedString, Option<SharedString>)>;

pub(crate) fn collect_definitions(nodes: &[BlockNode], defs: &mut Defs) {
    for node in nodes {
        match node {
            BlockNode::Definition {
                identifier,
                url,
                title,
                ..
            } => {
                // CommonMark uses the first definition for each label.
                defs.entry(identifier.to_lowercase().into())
                    .or_insert_with(|| (url.clone(), title.clone()));
            }
            BlockNode::Root { children, .. }
            | BlockNode::Blockquote { children, .. }
            | BlockNode::List { children, .. }
            | BlockNode::ListItem { children, .. } => collect_definitions(children, defs),
            _ => {}
        }
    }
}

fn import_inline_node(node: &InlineNode) -> InlineText {
    let merged_marks = || {
        let mut mark = TextMark::default();
        for (_, layer) in node.mark_runs() {
            mark.merge(layer.clone());
        }
        mark
    };
    if let Some(custom) = node.as_custom() {
        return InlineText::atom(InlineAtom::Custom(custom.clone()), merged_marks());
    }
    if let Some(image) = node.as_image() {
        return InlineText::atom(InlineAtom::Image(image.clone()), merged_marks());
    }
    let text: &str = node.text();
    let mut cuts = vec![0, text.len()];
    for (range, _) in node.mark_runs() {
        cuts.push(range.start.min(text.len()));
        cuts.push(range.end.min(text.len()));
    }
    cuts.sort_unstable();
    cuts.dedup();
    let mut out = InlineText::new();
    for pair in cuts.windows(2) {
        let (lo, hi) = (pair[0], pair[1]);
        if lo >= hi || !text.is_char_boundary(lo) || !text.is_char_boundary(hi) {
            continue;
        }
        let mut mark = TextMark::default();
        for (range, layer) in node.mark_runs() {
            if range.start <= lo && hi <= range.end {
                mark.merge(layer.clone());
            }
        }
        out.push(InlineText::plain(&text[lo..hi], mark));
    }
    out
}

/// Footnotes and unsupported HTML are outside the editable block vocabulary. Keep their original
/// source in opaque, selectable atoms rather than accepting the display
/// parser's decorated-prose projection. Each atom is part of the editor document.
pub(crate) fn preserve_source_extensions(extensions: MarkdownExtensions) -> MarkdownExtensions {
    source_atoms(extensions, None)
}

fn source_atoms(extensions: MarkdownExtensions, input: Option<SourceText>) -> MarkdownExtensions {
    use gpui_kit::base::text::{MarkdownParseContext, MarkdownPlugin};

    struct SourceAtom {
        block: bool,
        input: Option<SourceText>,
    }
    impl MarkdownPlugin for SourceAtom {
        fn name(&self) -> &str {
            if self.block {
                "editor-source-block"
            } else {
                "editor-source-inline"
            }
        }
        fn is_block(&self) -> bool {
            self.block
        }
        fn parse(&self, node: &Node, cx: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
            let input = self.input.as_ref()?;
            let known_html = if let Node::Html(html) = node {
                let lower = html.value.to_ascii_lowercase();
                let tag = lower
                    .trim_start_matches('<')
                    .trim_start_matches('/')
                    .split(|ch: char| !ch.is_ascii_alphabetic())
                    .next()
                    .unwrap_or_default();
                matches!(tag, "u" | "mark" | "em" | "strong" | "s" | "del" | "br")
            } else {
                false
            };
            let accepts = if self.block {
                matches!(node, Node::FootnoteDefinition(_))
                    || (matches!(node, Node::Html(_)) && !known_html)
            } else {
                matches!(node, Node::FootnoteReference(_))
                    || (matches!(node, Node::Html(_)) && !known_html)
            };
            if !accepts {
                return None;
            }
            let pos = node.position()?;
            let (document, start, source) = match input {
                SourceText::Current => (cx.source(), pos.start.offset, cx.node_source(node)?),
                SourceText::OriginalHtml(html) => {
                    let start = cx.offset() + pos.start.offset;
                    let end = cx.offset() + pos.end.offset;
                    (
                        html.source.as_ref(),
                        start,
                        html.original_source(start..end)?,
                    )
                }
            };
            let source = if self.block {
                block_source(document, start, source)
            } else {
                source.to_owned()
            };
            Some(
                MarkdownNode::new(self.name(), ())
                    .text(source.clone())
                    .markdown(source),
            )
        }
    }
    extensions
        .plugin(SourceAtom {
            block: true,
            input: input.clone(),
        })
        .plugin(SourceAtom {
            block: false,
            input,
        })
}
