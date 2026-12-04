/**
 * The API's Markdown as sanitised HTML: marked with the app's link, image,
 * heading and mention rules, DOMPurify as a second layer, keys marked for
 * tiles, and the mentions, keys and issue files the text holds.
 * Framework-free, but needs a DOM.
 */

export {
  FILE_IMAGE_SOURCE_ATTRIBUTE,
  MARKDOWN_CLASSES,
  createMarkdownParser,
  type MarkdownParserOptions,
} from "./markdown-parser.ts";

export {
  MENTION_CLASS,
  MENTION_MEMBER_ATTRIBUTE,
  MENTION_PATTERN,
  mentionExtension,
} from "./mentions.ts";

export {
  FILE_INDEX_ATTRIBUTE,
  REF_KEY_ATTRIBUTE,
  REF_REVISION_ATTRIBUTE,
  renderMarkdown,
  type MarkdownFile,
  type MarkdownMention,
  type MarkdownReference,
  type RenderMarkdownOptions,
  type RenderedMarkdown,
} from "./render-markdown.ts";

export { sanitiseMarkdownHtml } from "./sanitise.ts";

export { escapeHtml, isExternalHref, safeHref } from "./safe-href.ts";
