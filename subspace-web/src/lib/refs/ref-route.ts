import type { RefKind } from "./ref-pattern.ts";

/**
 * Where a key's tile goes: `/issues/PLAT-12`, `/decisions/D-00042-PLAT`,
 * `/documents/PLAT-DOC-4`, with `?revision=2` when the text names one, or a
 * pull request's page on GitHub.
 */

interface RefTarget {
  readonly kind: RefKind;
  readonly key: string;
  readonly revision: number | null;
}

const SECTIONS: Readonly<Record<Exclude<RefKind, "pullRequest">, string>> = {
  decision: "decisions",
  document: "documents",
  issue: "issues",
};

/** The address a key opens. Built from the key, never taken from text. */
export function refPath(ref: RefTarget): string {
  if (ref.kind === "pullRequest")
    return `https://github.com/${ref.key.replace("#", "/pull/")}`;

  const path = `/${SECTIONS[ref.kind]}/${encodeURIComponent(ref.key)}`;

  return ref.kind === "document" && ref.revision !== null
    ? `${path}?revision=${ref.revision}`
    : path;
}

/** The label of the sheet's open action: `Open PLAT-12`, `Open PLAT-DOC-4 revision 2`, `Open pull request`. */
export function refOpenLabel(ref: RefTarget): string {
  if (ref.kind === "pullRequest") return "Open pull request";

  return ref.kind === "document" && ref.revision !== null
    ? `Open ${ref.key} revision ${ref.revision}`
    : `Open ${ref.key}`;
}
