/** Working with every page of a home at once: its levels, and what a move or an archive takes along. */
import { maxDocumentLevels } from "@/integrations/documents/tree.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";

/** A page and how many levels below the starting point it is. */
export interface TreePage {
  readonly page: DocumentListItem;
  readonly level: number;
}

/** Every page below `parentId`, or below the top for null, in the order that the tree shows. */
export function pagesBelow(
  pages: readonly DocumentListItem[],
  parentId: string | null,
): readonly TreePage[] {
  const children = Map.groupBy(pages, (page) => page.parentId);

  const below = (id: string | null, level: number): TreePage[] =>
    (children.get(id) ?? []).flatMap((page) => [
      { page, level },
      ...below(page.id, level + 1),
    ]);

  return below(parentId, 1);
}

/** How many active pages are below one. */
export function activePagesBelow(
  pages: readonly DocumentListItem[],
  parentId: string,
) {
  return pagesBelow(pages, parentId).filter(
    ({ page }) => page.archivedAt === null,
  ).length;
}

const levelWords = ["six", "seven", "eight", "nine", "ten"];

/**
 * Why a page can't go to a place, or null when it can. The API checks the
 * same: archived pages keep their place, so they count towards the levels.
 */
export function moveProblem(
  pages: readonly DocumentListItem[],
  moving: DocumentListItem,
  target: TreePage | null,
) {
  if ((target?.page.id ?? null) === moving.parentId)
    return `“${moving.title}” is already there.`;

  if (target === null) return null;

  if (target.page.id === moving.id)
    return `“${moving.title}” can’t go under itself.`;

  const below = pagesBelow(pages, moving.id);

  if (below.some(({ page }) => page.id === target.page.id))
    return `“${target.page.title}” is below “${moving.title}”. Choose a page outside it.`;

  let deepest: TreePage = { page: moving, level: 0 };

  for (const item of below) if (item.level > deepest.level) deepest = item;

  const { page, level } = deepest;
  const extra = target.level + 1 + level - maxDocumentLevels;

  if (extra <= 0) return null;

  const title = `“${page.title}”${page.archivedAt === null ? "" : ", which is archived,"}`;

  return `That would put ${title} ${levelWords[extra - 1] ?? "too many"} levels down. Five is the most.`;
}

/** Why a page did not move: a conflict is read again, and left to the person. */
export function notMoved(title: string, error: unknown) {
  const problem = toApiError(error);

  return problem.kind === "versionConflict"
    ? `“${title}” changed before your move, so it was not moved. Check it, then move it again.`
    : `“${title}” was not moved. ${writeProblem(problem, "document")}`;
}
