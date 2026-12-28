/**
 * Draws the pictures the mock data shows: screenshots of the fictional
 * Marsh product, from the pages in `pages/`. Run it after changing a page
 * and commit what it writes to `src/mocks/assets/`:
 *
 *   node scripts/mock-pictures/make.ts [name…]
 *
 * With names, it redraws only those. It needs Playwright's Chromium;
 * `CHROMIUM_PATH` points it at another one.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { chromium } from "@playwright/test";

import { pictures } from "./pictures.ts";

import type { Picture } from "./pictures.ts";
import type { Page } from "@playwright/test";

const sources = import.meta.dirname;
const projectRoot = join(sources, "../..");
const assets = join(projectRoot, "src/mocks/assets");

const fonts = [
  ["Inter Variable", "inter", "inter-latin-wght-normal.woff2"],
  [
    "JetBrains Mono Variable",
    "jetbrains-mono",
    "jetbrains-mono-latin-wght-normal.woff2",
  ],
] as const;

function fontFace([family, folder, file]: (typeof fonts)[number]) {
  const path = `node_modules/@fontsource-variable/${folder}/files/${file}`;
  const data = readFileSync(join(projectRoot, path)).toString("base64");

  return `@font-face { font-family: "${family}"; font-weight: 100 900; src: url(data:font/woff2;base64,${data}); }`;
}

function source(name: string) {
  return readFileSync(join(sources, name), "utf8");
}

function documentOf(picture: Picture) {
  const content = source(`pages/${picture.name}.html`);

  const body =
    picture.shell === undefined
      ? content
      : source(`${picture.shell}.html`).replace("{{content}}", () => content);

  const marked = body.replace(
    `data-nav="${picture.section ?? ""}"`,
    'aria-current="page"',
  );

  return [
    '<!doctype html><html lang="en-GB"><meta charset="utf-8"><style>',
    ...fonts.map((font) => fontFace(font)),
    source("portal.css"),
    `</style><body>${marked}</body></html>`,
  ].join("\n");
}

async function draw(page: Page, picture: Picture) {
  await page.setViewportSize({ width: picture.width, height: picture.height });
  await page.setContent(documentOf(picture));
  await page.evaluate("document.fonts.ready");

  const session = await page.context().newCDPSession(page);

  const { data } = await session.send("Page.captureScreenshot", {
    format: picture.format,
    ...(picture.format === "webp" && { quality: 84 }),
    clip: {
      x: 0,
      y: 0,
      width: picture.width,
      height: picture.height,
      scale: picture.scale,
    },
  });

  return Buffer.from(data, "base64");
}

const wanted = process.argv.slice(2);

const browser = await chromium.launch({
  ...(process.env["CHROMIUM_PATH"] !== undefined && {
    executablePath: process.env["CHROMIUM_PATH"],
  }),
});

await Promise.all(
  pictures
    .filter(({ name }) => wanted.length === 0 || wanted.includes(name))
    .map(async (picture) => {
      const page = await browser.newPage();
      const bytes = await draw(page, picture);
      const file = `${picture.name}.${picture.format}`;

      writeFileSync(join(assets, file), bytes);
      console.log(`${file}: ${bytes.length} bytes`);
    }),
);

await browser.close();

const sizes = Object.fromEntries(
  readdirSync(assets)
    .filter((file) => /\.(?:png|webp)$/u.test(file))
    .toSorted()
    .map((file) => [file, readFileSync(join(assets, file)).length]),
);

writeFileSync(
  join(assets, "sizes.json"),
  `${JSON.stringify(sizes, null, 2)}\n`,
);
