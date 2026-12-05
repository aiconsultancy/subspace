import { describe, expect, it } from "vitest";

import { collectPages, pageCap } from "./pages.ts";

import type { Page, PageQuery } from "./pages.ts";

/** A list of `total` numbers served `size` at a time, counting the reads. */
function pagedList(total: number, size: number) {
  const reads: PageQuery[] = [];

  const read = async (page: PageQuery): Promise<Page<number>> => {
    reads.push(page);

    const { cursor } = page;

    const start = Number(cursor ?? "0");
    const end = start + size;

    return {
      items: Array.from(
        { length: Math.max(0, Math.min(size, total - start)) },
        (_, index) => start + index,
      ),
      nextCursor: end < total ? String(end) : null,
    };
  };

  return { read, reads };
}

describe("collectPages", () => {
  it("reads every page in order, each with the cursor before it", async () => {
    const list = pagedList(5, 2);

    const result = await collectPages(list.read);

    expect(result.items).toStrictEqual([0, 1, 2, 3, 4]);
    expect(result.more).toBe(false);
    expect(list.reads).toStrictEqual([
      { limit: "200" },
      { limit: "200", cursor: "2" },
      { limit: "200", cursor: "4" },
    ]);
  });

  it("stops at the cap and says more rows exist", async () => {
    const list = pagedList(1000, 1);

    const result = await collectPages(list.read);

    expect(result.items).toHaveLength(pageCap);
    expect(result.more).toBe(true);
  });

  it("reads only the pages asked for", async () => {
    const list = pagedList(10, 2);

    const result = await collectPages(list.read, { limit: 2, maxPages: 1 });

    expect(result.items).toStrictEqual([0, 1]);
    expect(result.more).toBe(true);
    expect(list.reads).toStrictEqual([{ limit: "2" }]);
  });

  it("continues from a cursor read elsewhere", async () => {
    const list = pagedList(7, 2);

    const result = await collectPages(list.read, { limit: 2, cursor: "4" });

    expect(result.items).toStrictEqual([4, 5, 6]);
    expect(result.more).toBe(false);
    expect(list.reads).toStrictEqual([
      { limit: "2", cursor: "4" },
      { limit: "2", cursor: "6" },
    ]);
  });
});
