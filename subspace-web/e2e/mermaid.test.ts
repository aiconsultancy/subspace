import { expect, test } from "@playwright/test";

const gallery = "/src/components/content/harness/index.html?as=admin&latency=0";

test("the loading state hides Mermaid source and keeps the preview focused", async ({
  page,
}) => {
  const script = Promise.withResolvers<void>();

  await page.route("**/assets/mermaid/mermaid.min.js", async (route) => {
    await script.promise;
    await route.continue();
  });
  await page.goto(gallery, { waitUntil: "domcontentloaded" });

  const diagrams = page.getByRole("region", { name: "Diagrams" });

  const diagram = diagrams
    .getByRole("group", { name: "Diagram preview" })
    .first();

  try {
    await expect(diagram.getByRole("status")).toHaveText("Rendering diagram…");
    await expect(diagrams.getByText("Plan --> Build --> Review")).toHaveCount(
      0,
    );
    await diagram.focus();
  } finally {
    script.resolve();
  }

  const image = diagram.getByRole("img", { name: "Mermaid diagram" });
  await expect(image).toBeVisible();
  expect(
    await image.evaluate((img) =>
      "naturalWidth" in img ? img.naturalWidth : 0,
    ),
  ).toBeGreaterThan(0);
  await expect(diagram).toBeFocused();
  await expect(diagrams.getByText("Plan --> Build --> Review")).toBeHidden();
  await diagrams.getByText("Diagram source", { exact: true }).first().click();
  await expect(diagrams.getByText("Plan --> Build --> Review")).toBeVisible();

  await expect(
    diagrams
      .getByRole("status")
      .filter({ hasText: "The diagram could not be rendered." }),
  ).toBeVisible();
  await expect(diagrams.getByText("invalid diagram example")).toBeHidden();
  await diagrams.getByText("Diagram source", { exact: true }).last().click();
  await expect(diagrams.getByText("invalid diagram example")).toBeVisible();
});

test("an uploaded project diagram opens as an image with an explicit source view", async ({
  page,
}) => {
  await page.goto("/projects/PLAT?as=admin&latency=0");

  const files = page.getByRole("region", { name: /^Files/u });

  await files.getByLabel("Add files").setInputFiles([
    {
      name: "release-flow.mmd",
      mimeType: "application/octet-stream",
      buffer: Buffer.from(
        "graph LR\n  accTitle: Release work\n  accDescr: Shows build followed by deployment.\n  Build --> Deploy",
      ),
    },
  ]);

  await files
    .getByRole("button", { name: /^release-flow\.mmd, Mermaid diagram/u })
    .click();

  const viewer = page.getByRole("dialog", { name: "release-flow.mmd" });

  const image = viewer.getByRole("img", { name: "Release work" });

  await expect(image).toBeVisible();
  await expect(image).toHaveAccessibleDescription(
    "Shows build followed by deployment.",
  );
  await expect(viewer.getByText("Build --> Deploy")).toHaveCount(0);

  const source = viewer.getByRole("button", { name: "Show source" });

  await source.click();
  await expect(viewer.getByText("Build --> Deploy")).toBeVisible();
});

test("all queued diagrams time out when the renderer cannot start", async ({
  page,
}) => {
  await page.clock.install();
  await page.route("**/assets/mermaid/index.html", async (route) => {
    await route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><title>Diagram renderer</title>",
    });
  });
  await page.goto(gallery, { waitUntil: "domcontentloaded" });

  const diagrams = page.getByRole("region", { name: "Diagrams" });

  await expect(
    diagrams.getByText("Rendering diagram…", { exact: true }),
  ).toHaveCount(2);
  await page.clock.fastForward(16_000);
  await expect(
    diagrams.getByText("The diagram could not be rendered."),
  ).toHaveCount(2);
});

test("time spent in the queue leaves the next diagram's render time intact", async ({
  page,
}) => {
  const firstScript = Promise.withResolvers<void>();
  const secondScript = Promise.withResolvers<void>();
  const scripts = [firstScript.promise, secondScript.promise];

  await page.clock.install();
  await page.route("**/assets/mermaid/mermaid.min.js", async (route) => {
    await scripts.shift();
    await route.continue();
  });
  await page.goto(gallery, { waitUntil: "domcontentloaded" });

  const diagrams = page.getByRole("region", { name: "Diagrams" });

  try {
    await expect(
      diagrams.getByText("Rendering diagram…", { exact: true }),
    ).toHaveCount(2);
    await page.clock.fastForward(8000);
    firstScript.resolve();

    await expect(
      diagrams.getByRole("img", { name: "Mermaid diagram" }),
    ).toBeVisible();
    await page.clock.fastForward(8000);
    await expect(
      diagrams.getByText("Rendering diagram…", { exact: true }),
    ).toHaveCount(1);
  } finally {
    firstScript.resolve();
    secondScript.resolve();
  }

  await expect(
    diagrams.getByText("The diagram could not be rendered."),
  ).toHaveCount(1);
});
