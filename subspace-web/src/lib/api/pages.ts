/**
 * Reading every page of a cursor-paged list. Every list in the app reads
 * through `collectPages`, so they all stop at the same cap.
 */

/** One page as the API sends it: the rows and the next page's cursor. */
export interface Page<Item> {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
}

/** The paging part of a list's query: the limit, and the cursor after page one. */
export interface PageQuery {
  readonly limit: string;
  readonly cursor?: string;
}

/** The largest page most lists accept. */
const largestPage = 200;

/**
 * The most pages a list reads: 10, so 2,000 rows at the largest page.
 */
export const pageCap = 10;

export interface CollectOptions {
  /** Rows per page, for lists whose largest page is under 200. */
  readonly limit?: number;
  /** Fewer pages than the cap, for a list that shows only its start. */
  readonly maxPages?: number;
  /** Where to start: the cursor of a first page read elsewhere (a detail's). */
  readonly cursor?: string;
}

/** The row type of a page. */
type ItemOf<P extends Page<unknown>> = P["items"][number];

export interface CollectedPages<P extends Page<unknown>> {
  readonly items: readonly ItemOf<P>[];
  /** The cap stopped the read: more rows exist than `items` holds. */
  readonly more: boolean;
  /** The last page read, for lists that send more than rows (a version). */
  readonly last: P;
}

/**
 * Reads pages until the last one or the cap, whichever comes first. `read`
 * gets each page's query to send; each needs the cursor of the one before.
 */
export async function collectPages<P extends Page<unknown>>(
  read: (page: PageQuery) => Promise<P>,
  { limit = largestPage, maxPages = pageCap, cursor }: CollectOptions = {},
): Promise<CollectedPages<P>> {
  async function from(
    page: PageQuery,
    found: readonly ItemOf<P>[],
    pagesLeft: number,
  ): Promise<CollectedPages<P>> {
    const last = await read(page);
    const items = [...found, ...last.items];

    if (last.nextCursor === null) return { items, more: false, last };

    if (pagesLeft <= 1) return { items, more: true, last };

    return from({ ...page, cursor: last.nextCursor }, items, pagesLeft - 1);
  }

  const first: PageQuery =
    cursor === undefined
      ? { limit: String(limit) }
      : { limit: String(limit), cursor };

  return from(first, [], maxPages);
}
