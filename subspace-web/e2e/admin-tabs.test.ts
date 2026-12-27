import { expect, test } from "@playwright/test";

const pages = [
  ["/admin/people", "People"],
  ["/admin/access", "Initiatives and access"],
  ["/admin/fleet-access", "Fleet access"],
  ["/admin/fleet-activity", "Fleet activity"],
  ["/admin/document-types", "Organisation"],
] as const;

/* The first width is the narrowest that shows a page's description. */
for (const width of [720, 1280])
  test(`the tabs keep their place on every page at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });

    const places: unknown[] = [];

    for (const [path, title] of pages) {
      await page.goto(`${path}?as=admin&latency=0`);
      await expect(
        page.getByRole("heading", { level: 1, name: title }),
      ).toBeVisible({ timeout: 15_000 });

      const box = await page
        .getByRole("navigation", { name: "Admin", exact: true })
        .boundingBox();

      places.push({ path, x: box?.x, y: box?.y });
    }

    const [first] = places;

    expect(places).toStrictEqual(
      pages.map(([path]) => ({ ...(first as object), path })),
    );
  });
