import { describe, expect, it } from "vitest";

import { createCatalogueTrail } from "./access-reads.ts";

describe("catalogue trail", () => {
  it("keeps recently revisited pages when the catalogue trail fills up", () => {
    const trail = createCatalogueTrail();

    for (let page = 1; page <= 100; page++)
      trail.remember(String(page), String(page - 1));

    trail.remember("1", null);
    trail.remember("101", "100");

    expect(trail.previous("1")).toBeNull();
    expect(trail.previous("2")).toBeUndefined();
    expect(trail.previous("101")).toBe("100");
  });

  it("remembers the open pages until access changes", () => {
    const trail = createCatalogueTrail();

    trail.setOpen("handbook", true);
    trail.setOpen("offline", true);
    trail.setOpen("offline", false);

    expect(trail.isOpen("handbook")).toBe(true);
    expect(trail.isOpen("offline")).toBe(false);

    trail.clear();

    expect(trail.isOpen("handbook")).toBe(false);
  });
});
