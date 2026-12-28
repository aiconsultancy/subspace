import { expect, test } from "@playwright/test";

/* The first width is the narrowest that shows a page's description. */
for (const width of [720, 1280])
  test(`the tabs keep their place on every page at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/admin/people?as=admin&latency=0");

    const heading = page.getByRole("heading", { level: 1 });
    const tabs = page.getByRole("navigation", { name: "Admin", exact: true });

    const fleets = page.getByRole("navigation", {
      name: "Fleets",
      exact: true,
    });

    await expect(heading).toHaveText("People", { timeout: 15_000 });
    await expect(tabs).toBeVisible();

    const place = await tabs.boundingBox();

    for (const [row, link, title] of [
      [tabs, "Initiatives", "Initiatives and access"],
      [tabs, "Fleets", "Fleet access"],
      [fleets, "Fleet activity", "Fleet activity"],
      [tabs, "Organisation", "Organisation"],
    ] as const) {
      await row.getByRole("link", { name: link, exact: true }).click();
      await expect(heading).toHaveText(title);
      expect(await tabs.boundingBox(), title).toStrictEqual(place);
    }

    // A project's tabs start at the same point.
    await page.goto("/projects/PLAT?as=admin&latency=0");
    await expect(heading).toHaveText("Platform API");
    await expect(
      page
        .getByRole("navigation", { name: "Platform API pages" })
        .boundingBox(),
    ).resolves.toMatchObject({ x: place?.x, y: place?.y });
  });
