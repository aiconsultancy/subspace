/** Working with every page of a home: its levels, and what a move or an archive takes along. */
import { maxDocumentLevels } from "@/integrations/documents/types.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";

/** A page and how many levels below the starting point it is. */
export interface TreePage {
  readonly page: DocumentListItem;
  readonly level: number;
}

/** The pages of a home, archived ones included, by the page they are under; null for the top. */
export type PagesByParent = ReadonlyMap<
  string | null,
  readonly DocumentListItem[]
>;

export function byParent(pages: readonly DocumentListItem[]): PagesByParent {
  return Map.groupBy(pages, ({ parentId }) => parentId);
}

export function isActive({ archivedAt }: Pick<DocumentListItem, "archivedAt">) {
  return archivedAt === null;
}

/** Every page below `parentId`, or below the top for null, in the order that the tree shows. */
export function pagesBelow(
  pages: PagesByParent,
  parentId: string | null,
  level = 1,
): readonly TreePage[] {
  return (pages.get(parentId) ?? []).flatMap((page) => [
    { page, level },
    ...pagesBelow(pages, page.id, level + 1),
  ]);
}

/** The active pages below one, which are those that the tree shows. */
export function activePagesBelow(
  pages: PagesByParent,
  parentId: string | null,
) {
  return pagesBelow(pages, parentId).filter(({ page }) => isActive(page));
}

const levelWords = ["six", "seven", "eight", "nine", "ten"];

/**
 * Why a page can't go to a place, or null when it can. The API checks the
 * same: archived pages keep their place, so they count towards the levels.
 */
export function moveProblem(
  pages: PagesByParent,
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
