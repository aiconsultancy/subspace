import { Fragment, createElement } from "react";

import { publicPath } from "@/lib/base-path.ts";
import {
  FILE_IMAGE_SOURCE_ATTRIBUTE,
  FILE_INDEX_ATTRIBUTE,
  MARKDOWN_CLASSES,
  REF_KEY_ATTRIBUTE,
  REF_REVISION_ATTRIBUTE,
} from "@/lib/markdown/index.ts";
import { REF_KIND_ATTRIBUTE } from "@/lib/refs/ref-dom.ts";

import { CodeBlock } from "./CodeBlock.tsx";
import { MermaidDiagram } from "./MermaidDiagram.tsx";
import { MarkdownFileImage } from "./MarkdownFileImage.tsx";
import { RefMark } from "./RefMark.tsx";

import type { ComponentType, ReactNode } from "react";
import type { TextRange } from "@/lib/markdown/source-positions.ts";
import type { RefKind } from "@/lib/refs/ref-pattern.ts";

/**
 * Turns the sanitised HTML `renderMarkdown` gives into React elements, so
 * keys become tiles, issue-file links open the viewer and issue-file
 * images load with the sign-in token, all inside React. The HTML is
 * already sanitised; this only copies elements, attributes and text.
 */

export interface MarkdownTreeActions {
  readonly codeCopies?: readonly string[] | undefined;
  /** Opens the viewer on the text's file at `index`. */
  readonly openFile: (index: number, opener: HTMLElement) => void;
  /** Without it the text is plain text. */
  readonly runs?: TextRuns | undefined;
}

/** A run of the shown text, by its place in the `textContent` of the HTML. */
export interface TextRun extends TextRange {
  /** Inside a link, which can hold no control of its own. */
  readonly linked: boolean;
  /** The text, or the tile that stands for it. */
  readonly children: ReactNode;
}

/** Draws the text run by run, for a page that marks parts of it. */
export interface TextRuns {
  readonly Run: ComponentType<TextRun>;
  /** Goes before a link, for what the runs in it can't hold. */
  readonly BeforeLink: ComponentType<{ readonly within: TextRange }>;
}

interface TreeContext extends MarkdownTreeActions {
  readonly copies: ReadonlyMap<Element, string>;
  /** Where each text node starts in the text of the whole. */
  readonly starts: ReadonlyMap<Node, number>;
  readonly linked: boolean;
}

/** Elements that never have children. */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "br",
  "col",
  "hr",
  "img",
  "wbr",
]);

/** HTML attribute names React spells differently. */
const REACT_NAMES: Readonly<Record<string, string>> = {
  class: "className",
  colspan: "colSpan",
  rowspan: "rowSpan",
  tabindex: "tabIndex",
};

/** Boolean attributes the sanitiser may keep. */
const BOOLEAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  "hidden",
  "open",
  "reversed",
]);

/** Table parts, where HTML allows no text: their whitespace between rows and cells is dropped. */
const TABLE_PARTS: ReadonlySet<string> = new Set([
  "colgroup",
  "table",
  "tbody",
  "tfoot",
  "thead",
  "tr",
]);

const LIST_BLOCKS = "blockquote, h3, h4, h5, h6, hr, ol, p, pre, table, ul";

const REF_KINDS: readonly RefKind[] = [
  "decision",
  "document",
  "issue",
  "pullRequest",
];

function readRefKind(value: string | null): RefKind | undefined {
  return REF_KINDS.find((kind) => kind === value);
}

function readIndex(value: string | null): number | null {
  const index = Number(value);

  return value !== null && Number.isInteger(index) && index >= 0 ? index : null;
}

function elementProps(element: Element, key: string) {
  const props: Record<string, boolean | string> = { key };

  for (const { name, value } of Array.from(element.attributes)) {
    if (name === "style" || name.startsWith("on")) continue;

    // A link into the app opens it in the folder it is served from.
    const text =
      name === "href" && value.startsWith("/") ? publicPath(value) : value;

    props[REACT_NAMES[name] ?? name] = BOOLEAN_ATTRIBUTES.has(name)
      ? true
      : text;
  }

  return props;
}

function textStarts(root: Node) {
  const starts = new Map<Node, number>();
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let position = 0;

  while (texts.nextNode() !== null) {
    starts.set(texts.currentNode, position);
    position += texts.currentNode.textContent?.length ?? 0;
  }

  return starts;
}

/** Where the text inside `node` stands; null when it holds none. */
function textRange(node: Node, { starts }: TreeContext): TextRange | null {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const first = node.nodeType === Node.TEXT_NODE ? node : walker.nextNode();
  const start = first === null ? undefined : starts.get(first);

  return start === undefined
    ? null
    : { start, end: start + (node.textContent ?? "").length };
}

/** `children` as a run of text, when the text is drawn in runs. */
function drawRun(
  node: Node,
  children: ReactNode,
  context: TreeContext,
  key: string,
): ReactNode {
  const { runs, linked } = context;
  const range = runs && textRange(node, context);

  // The line ends between blocks show nothing.
  return range && !/^\s*\n\s*$/u.test(node.textContent ?? "") ? (
    <runs.Run key={key} start={range.start} end={range.end} linked={linked}>
      {children}
    </runs.Run>
  ) : (
    children
  );
}

function convertChildren(
  parent: ParentNode,
  context: TreeContext,
  path: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];

  const inTablePart =
    parent instanceof Element && TABLE_PARTS.has(parent.localName);

  for (const [position, child] of Array.from(parent.childNodes).entries()) {
    if (
      inTablePart &&
      child.nodeType === Node.TEXT_NODE &&
      (child.textContent ?? "").trim() === ""
    )
      continue;

    nodes.push(convertNode(child, context, `${path}.${position}`));
  }

  return nodes;
}

/** Tight lists have bare text alongside blocks. Give each run its own measure. */
function convertMixedListItem(
  element: Element,
  context: TreeContext,
  path: string,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let prose: ReactNode[] = [];

  const addProse = () => {
    if (prose.length === 0) return;

    nodes.push(
      <span className="markdown-list-prose" key={nodes.length}>
        {prose}
      </span>,
    );
    prose = [];
  };

  for (const [position, child] of Array.from(element.childNodes).entries()) {
    const node = convertNode(child, context, `${path}.${position}`);

    if (child instanceof Element && child.matches(LIST_BLOCKS)) {
      addProse();
      nodes.push(node);
    } else prose.push(node);
  }

  addProse();

  return nodes;
}

function refElement(
  element: Element,
  context: TreeContext,
  key: string,
): ReactNode {
  const kind = readRefKind(element.getAttribute(REF_KIND_ATTRIBUTE));
  const refKey = element.getAttribute(REF_KEY_ATTRIBUTE);

  if (kind === undefined || refKey === null) return element.textContent;

  // The tile stands for its text as a whole.
  const inner = { ...context, runs: undefined };

  const tile = (
    <RefMark
      key={key}
      kind={kind}
      refKey={refKey}
      label={element.textContent}
      revision={readIndex(element.getAttribute(REF_REVISION_ATTRIBUTE))}
      link={
        element.localName === "a"
          ? createElement(
              "a",
              elementProps(element, key),
              ...convertChildren(element, inner, key),
            )
          : undefined
      }
    />
  );

  return drawRun(element, tile, context, key);
}

/** A highlighted token still occupies the same place in the document. */
function codeRenderer(code: Element, context: TreeContext) {
  const { runs } = context;
  const range = runs && textRange(code, context);

  if (!runs || !range) return;

  return function renderText(text: string, offset: number) {
    const start = range.start + offset;

    return (
      <runs.Run start={start} end={start + text.length} linked={false}>
        {text}
      </runs.Run>
    );
  };
}

function convertElement(
  element: Element,
  context: TreeContext,
  key: string,
): ReactNode {
  const tag = element.localName;
  const fileIndex = readIndex(element.getAttribute(FILE_INDEX_ATTRIBUTE));

  if (element.hasAttribute(REF_KIND_ATTRIBUTE))
    return refElement(element, context, key);

  if (tag === "img" && element.hasAttribute(FILE_IMAGE_SOURCE_ATTRIBUTE)) {
    return (
      <MarkdownFileImage
        key={key}
        url={element.getAttribute(FILE_IMAGE_SOURCE_ATTRIBUTE) ?? ""}
        alt={element.getAttribute("alt") ?? ""}
        title={element.getAttribute("title")}
        onOpen={(opener) => {
          if (fileIndex !== null) context.openFile(fileIndex, opener);
        }}
      />
    );
  }

  const props = elementProps(element, key);

  // Keep the table native inside the focusable scroll area.
  if (tag === "table") {
    return (
      <div
        key={key}
        className="markdown-table-scroll"
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The wrapper names the native table's scroll area.
        role="group"
        aria-label="Table"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The focused wrapper scrolls with the arrow keys.
        tabIndex={0}
        data-scrolls=""
      >
        {createElement(tag, props, ...convertChildren(element, context, key))}
      </div>
    );
  }

  if (tag === "pre" && element.firstElementChild?.localName === "code") {
    const code = element.firstElementChild;

    if (/^language-(?:mermaid|mmd)$/iu.test(code.className)) {
      return <MermaidDiagram key={key} source={code.textContent} />;
    }

    return (
      <CodeBlock
        key={key}
        source={code.textContent}
        copySource={context.copies.get(code)}
        language={code.className.replace(/^language-/u, "")}
        renderText={codeRenderer(code, context)}
      />
    );
  }

  if (tag === "a" && fileIndex !== null) {
    return (
      <a
        key={key}
        href={element.getAttribute("href") ?? undefined}
        title={element.getAttribute("title") ?? undefined}
        className={element.getAttribute("class") ?? undefined}
        aria-haspopup="dialog"
        onClick={(event) => {
          event.preventDefault();
          context.openFile(fileIndex, event.currentTarget);
        }}
      >
        {convertChildren(element, context, key)}
      </a>
    );
  }

  if (VOID_ELEMENTS.has(tag)) return createElement(tag, props);

  if (
    tag === "li" &&
    Array.from(element.children).some((child) => child.matches(LIST_BLOCKS))
  )
    return createElement(
      tag,
      props,
      ...convertMixedListItem(element, context, key),
    );

  return createElement(tag, props, ...convertChildren(element, context, key));
}

function convertNode(node: Node, context: TreeContext, key: string): ReactNode {
  if (node.nodeType === Node.TEXT_NODE)
    return drawRun(node, node.textContent, context, key);

  if (!(node instanceof Element)) return null;

  // A task's tick is not in the text, and a tile makes its own link.
  if (node.classList.contains(MARKDOWN_CLASSES.task))
    return convertElement(node, { ...context, runs: undefined }, key);

  if (node.localName !== "a" || node.hasAttribute(REF_KIND_ATTRIBUTE))
    return convertElement(node, context, key);

  const { runs } = context;
  const range = runs && textRange(node, context);

  return (
    <Fragment key={key}>
      {range ? <runs.BeforeLink within={range} /> : null}
      {convertElement(node, { ...context, linked: true }, key)}
    </Fragment>
  );
}

/** React elements for sanitised Markdown HTML. */
export function markdownTree(
  html: string,
  actions: MarkdownTreeActions,
): ReactNode[] {
  if (html === "") return [];

  const template = document.createElement("template");

  // Sanitised by renderMarkdown; a template's content is inert.
  template.innerHTML = html;
  const copies = new Map<Element, string>();

  if (actions.codeCopies?.length) {
    const blocks = template.content.querySelectorAll("pre > code");

    for (const [index, code] of blocks.entries()) {
      const source = actions.codeCopies[index];

      if (source !== undefined) copies.set(code, source);
    }
  }

  return convertChildren(
    template.content,
    {
      ...actions,
      copies,
      starts: actions.runs ? textStarts(template.content) : new Map(),
      linked: false,
    },
    "m",
  );
}
