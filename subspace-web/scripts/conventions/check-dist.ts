/**
 * Checks the production build in `dist/`: no mock code (the mock marker,
 * the fixture e-mail domain or MSW's worker), no font inlined as a `data:`
 * URL, no font but basic Latin in the entry, and an entry bundle within its
 * Brotli budget. With `--expect-mock`, checks the reverse on a mock build,
 * which proves the scan finds what it looks for. `scripts/check-demo.ts`
 * checks the demo build.
 *
 * Usage: node scripts/conventions/check-dist.ts [--expect-mock] [dir]
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

import { lackingPictures, strayPictures } from "./sample-pictures.ts";
import { formatFindings, projectRoot } from "./shared.ts";

import type { Finding } from "./shared.ts";

/**
 * Brotli bytes of everything the entry HTML loads before the first render.
 * Measured at 95,166 bytes on 4 December 2026 for the route skeleton, plus
 * 25% headroom. Raise it only on purpose, in its own commit, with the reason.
 * Raised to 120,000 on 12 December 2026: project files and the Project
 * evidence menu entry brought the entry to 119,070 bytes.
 * Raised to 121,000 on 27 December 2026: the Channels routes, icon and lazy
 * menu entry brought it from about 119,600 to 120,466 bytes. The pages
 * themselves load on demand.
 * Raised to 122,000 on 27 December 2026: the rules that stack wide tables and
 * wrap the top bar on a phone brought it to 121,063 bytes. All styles load
 * with the entry.
 * Raised to 123,000 on 28 December 2026: #871, #881, #886 and #896 will bring
 * it from about 121,500 to about 121,950 bytes, mostly with the rules that
 * stack issue and decision rows by their own width. Any edit can move it by
 * some 130 bytes, as the entry lists the hashed name of every lazy file.
 * Raised to 125,500 on 29 December 2026: project navigation and the new
 * responsive workspace, thread and document styles bring the combined
 * entry to 124,689 bytes after keeping reference scanning and crew queries
 * out of the initial route imports. The views still load on demand.
 */
export const entryBudgetBytes = 125_500;

/** Strings that exist only in mock code (see src/mocks/markers.ts). */
export const mockMarkers = ["subspace-web-mock-api", "example.test"];

export const mockOnlyFiles = ["mockServiceWorker.js"];

const textFile = /\.(?:css|html|js|json|map|mjs|svg|txt)$/u;

function filesUnder(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);

    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

export interface DistFile {
  readonly path: string;
  readonly content: Buffer;
}

export function readDist(directory: string): DistFile[] {
  return filesUnder(directory).map((path) => ({
    path: relative(directory, path),
    content: readFileSync(path),
  }));
}

/** Where each mock marker and mock-only file appears. */
export function mockTraces(files: readonly DistFile[]) {
  const traces: Finding[] = [];

  for (const file of files) {
    if (mockOnlyFiles.some((name) => file.path.endsWith(name)))
      traces.push({ file: file.path, message: "mock-only file" });

    if (!textFile.test(file.path)) continue;

    const text = file.content.toString("utf8");

    for (const marker of mockMarkers)
      if (text.includes(marker))
        traces.push({ file: file.path, message: `contains "${marker}"` });
  }

  return traces;
}

/** The assets the entry HTML loads up front: scripts, preloads, styles. */
export function entryAssets(html: string) {
  const references = html.matchAll(
    /<(?:script|link)\b[^>]*?\b(?:src|href)="\/(?<path>assets\/[^"]+)"[^>]*>/gu,
  );

  return [...references].flatMap((match) => {
    const path = match.groups?.["path"];

    return path === undefined || !/\.(?:css|js)$/u.test(path) ? [] : [path];
  });
}

export function brotliSize(content: Buffer) {
  return brotliCompressSync(content, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
  }).length;
}

/** The files the entry HTML loads up front. */
function entryFiles(files: readonly DistFile[]) {
  const html = files.find((file) => file.path === "index.html");

  if (!html) throw new Error("the build has no index.html");

  const assets = entryAssets(html.content.toString("utf8"));

  if (assets.length === 0)
    throw new Error("index.html loads no assets; the budget would be empty");

  return assets.map((asset) => {
    const file = files.find((item) => item.path === asset);

    if (!file) throw new Error(`index.html loads ${asset}, which is missing`);

    return file;
  });
}

export function entrySize(files: readonly DistFile[]) {
  return entryFiles(files).reduce(
    (total, file) => total + brotliSize(file.content),
    0,
  );
}

/** Fonts beyond basic Latin in the entry: `all-fonts.css` loads them later. */
function entryFonts(files: readonly DistFile[]): Finding[] {
  return entryFiles(files).flatMap(({ path, content }) =>
    [
      ...content.toString("utf8").matchAll(/url\([^)]+\.(?:woff2?|ttf|otf)/gu),
    ].flatMap(([font]) =>
      /-latin-(?!ext-)/u.test(font)
        ? []
        : [
            {
              file: path,
              message: `the entry declares ${font}); only basic Latin loads with it`,
            },
          ],
    ),
  );
}

/**
 * Stylesheets that embed a font as a `data:` URL. The API serves the app
 * with `font-src 'self'`, so the browser refuses such a font.
 */
export function inlineFonts(files: readonly DistFile[]): Finding[] {
  return files.flatMap((file) =>
    file.path.endsWith(".css") &&
    /url\(\s*["']?data:(?:font\/|application\/(?:x-)?font)/iu.test(
      file.content.toString("utf8"),
    )
      ? [
          {
            file: file.path,
            message:
              "a font is inlined as a data: URL, which the API's font-src 'self' refuses",
          },
        ]
      : [],
  );
}

export function checkProductionDist(files: readonly DistFile[]): Finding[] {
  const findings = [
    ...mockTraces(files).map((trace) => ({
      ...trace,
      message: `mock code in the production build: ${trace.message}`,
    })),
    ...inlineFonts(files),
    ...entryFonts(files),
  ];

  const size = entrySize(files);

  if (size > entryBudgetBytes)
    findings.push({
      file: "index.html",
      message: `entry bundle is ${size} Brotli bytes, over the ${entryBudgetBytes}-byte budget`,
    });

  return findings;
}

/** The names from `expected` that a build shows no trace of. */
export function missingTraces(
  files: readonly DistFile[],
  expected: readonly string[],
) {
  const traces = mockTraces(files);

  return expected.filter(
    (marker) =>
      !traces.some(
        (trace) =>
          trace.message.includes(marker) || trace.file.endsWith(marker),
      ),
  );
}

export function checkMockDist(files: readonly DistFile[]): Finding[] {
  return missingTraces(files, [...mockMarkers, ...mockOnlyFiles]).map(
    (marker) => ({
      file: "dist-mock",
      message: `the mock build lacks "${marker}", so the production scan proves nothing`,
    }),
  );
}

function main(argv: readonly string[]) {
  const expectMock = argv.includes("--expect-mock");

  const directory =
    argv.find((argument) => !argument.startsWith("--")) ??
    (expectMock ? "dist-mock" : "dist");

  const files = readDist(join(projectRoot, directory));

  const findings = expectMock
    ? [...checkMockDist(files), ...lackingPictures(files)]
    : [...checkProductionDist(files), ...strayPictures(files)];

  if (findings.length > 0) {
    console.error(formatFindings(findings));
    process.exitCode = 1;

    return;
  }

  if (!expectMock)
    console.log(
      `Entry bundle: ${entrySize(files)} of ${entryBudgetBytes} Brotli bytes; no mock code.`,
    );
}

if (import.meta.main) main(process.argv.slice(2));
