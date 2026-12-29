/**
 * Issue, decision and document keys in text: recognising them for the
 * projects a person can open, cutting text into plain runs and keys, the
 * paths the keys open, and placing tiles in a DOM tree. Framework-free.
 */

export {
  REF_GROUP_CLASS,
  REF_KEY_ATTRIBUTE,
  REF_KIND_ATTRIBUTE,
  REF_REVISION_ATTRIBUTE,
  REF_SKIPPED_ELEMENTS,
  linkRefs,
  type RefSkip,
} from "./ref-dom.ts";

export { PROJECT_KEY_PATTERN } from "./project-key.ts";

export {
  codeSpanRanges,
  compileRefPattern,
  findRefs,
  type RefKind,
  type RefMatch,
  type RefPattern,
} from "./ref-pattern.ts";

export { refOpenLabel, refPath } from "./ref-route.ts";

export {
  closingPunctuation,
  openingPunctuation,
  tokeniseRefs,
  type RefToken,
} from "./ref-tokens.ts";
