import type { RefMatch } from "./ref-pattern.ts";

/**
 * Where a key's tile goes: `/issues/PLAT-12`, `/decisions/D-00042-PLAT`,
 * `/documents/PLAT-DOC-4`, with `?revision=2` when the text names one.
 */

type RefTarget = Pick<RefMatch, "key" | "kind" | "revision">;

const SECTIONS: Readonly<Record<RefMatch["kind"], string>> = {
  decision: "decisions",
  document: "documents",
  issue: "issues",
};

/** The app path a key opens. */
export function refPath(ref: RefTarget): string {
  const path = `/${SECTIONS[ref.kind]}/${encodeURIComponent(ref.key)}`;

  return ref.kind === "document" && ref.revision !== null
    ? `${path}?revision=${ref.revision}`
    : path;
}

/** The label of the sheet's open action: `Open PLAT-12`, `Open PLAT-DOC-4 revision 2`. */
export function refOpenLabel(ref: RefTarget): string {
  return ref.kind === "document" && ref.revision !== null
    ? `Open ${ref.key} revision ${ref.revision}`
    : `Open ${ref.key}`;
}
