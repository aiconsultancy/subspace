import { describe, expect, it } from "vitest";

import { checkDemoDist } from "./check-demo.ts";

import type { DistFile } from "./conventions/check-dist.ts";

function file(path: string, content: string): DistFile {
  return { path, content: Buffer.from(content) };
}

describe("checkDemoDist", () => {
  const base = "/subspace/demo/";

  const page = (attributes: string) =>
    file(
      "index.html",
      `<meta name="robots" content="noindex"><script src="${base}assets/a.js"></script>${attributes}`,
    );

  const rest = [
    file("assets/a.js", '"subspace-web-mock-api someone@example.test"'),
    file("route-prefixes.json", '["issues","sign-in"]\n'),
  ];

  it("passes a demo that stays in its folder", () => {
    expect(
      checkDemoDist(
        [
          page('<a href="https://example.com/">'),
          file("assets/a.css", `a{background:url(${base}assets/a.svg)}`),
          ...rest,
        ],
        base,
      ),
    ).toStrictEqual([]);
  });

  it("reports what is loaded from outside the folder", () => {
    expect(
      checkDemoDist(
        [
          page('<link rel="icon" href="/favicon.svg">'),
          file("assets/a.css", "a{background:url(/assets/a.svg)}"),
          ...rest,
        ],
        base,
      ),
    ).toStrictEqual([
      {
        file: "index.html",
        message: `loads /favicon.svg, outside ${base}`,
      },
      {
        file: "assets/a.css",
        message: `loads /assets/a.svg, outside ${base}`,
      },
    ]);
  });

  it("reports a service worker, a manifest, and missing demo parts", () => {
    const findings = checkDemoDist(
      [
        file("index.html", `<link rel="manifest" href="${base}m">`),
        file("mockServiceWorker.js", ""),
        file("route-prefixes.json", "[]"),
      ],
      base,
    );

    expect(findings.map((finding) => finding.message)).toStrictEqual([
      'the demo lacks "subspace-web-mock-api": it has no mock API',
      'the demo lacks "example.test": it has no mock API',
      "the demo uses no service worker",
      "lacks the noindex tag",
      "links to a web manifest",
      "is missing or lists no pages, so its host cannot answer them",
    ]);
  });
});
