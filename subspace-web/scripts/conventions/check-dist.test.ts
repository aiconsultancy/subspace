import { describe, expect, it } from "vitest";

import {
  checkMockDist,
  checkProductionDist,
  entryAssets,
  entryBudgetBytes,
} from "./check-dist.ts";

import type { DistFile } from "./check-dist.ts";

function file(path: string, content: string): DistFile {
  return { path, content: Buffer.from(content) };
}

const html = file(
  "index.html",
  '<script type="module" crossorigin src="/assets/index-a1.js"></script><link rel="stylesheet" href="/assets/index-b2.css">',
);

describe("entryAssets", () => {
  it("lists the scripts and styles the HTML loads up front", () => {
    expect(entryAssets(html.content.toString())).toStrictEqual([
      "assets/index-a1.js",
      "assets/index-b2.css",
    ]);
  });
});

describe("checkProductionDist", () => {
  it("passes a clean build within budget", () => {
    expect(
      checkProductionDist([
        html,
        file("assets/index-a1.js", "console.log(1)"),
        file("assets/index-b2.css", "a{}"),
      ]),
    ).toStrictEqual([]);
  });

  it("reports mock markers and the mock worker", () => {
    const findings = checkProductionDist([
      html,
      file("assets/index-a1.js", 'const who = "someone@example.test";'),
      file("assets/index-b2.css", "a{}"),
      file("mockServiceWorker.js", ""),
    ]);

    expect(findings.map((finding) => finding.file)).toStrictEqual([
      "assets/index-a1.js",
      "mockServiceWorker.js",
    ]);
  });

  it("reports a font inlined as a data: URL, which the API's CSP refuses", () => {
    const findings = checkProductionDist([
      html,
      file("assets/index-a1.js", "console.log(1)"),
      file(
        "assets/index-b2.css",
        '@font-face{font-family:Mono;src:url(data:font/woff2;base64,d09GMg==) format("woff2")}a{background:url(data:image/svg+xml,%3Csvg%3E)}',
      ),
    ]);

    expect(findings).toStrictEqual([
      {
        file: "assets/index-b2.css",
        message:
          "a font is inlined as a data: URL, which the API's font-src 'self' refuses",
      },
    ]);
  });

  it.each([
    "inter-greek-wght-normal-d4.woff2",
    "inter-latin-ext-wght-normal-d4.woff2",
    "inter-greek-400-normal-d4.woff",
    "Inter-Regular-d4.ttf",
    "Inter-Regular-d4.otf",
  ])("reports %s in the entry, and not in a later style sheet", (name) => {
    const font = `@font-face{src:url(/assets/${name})}`;

    expect(
      checkProductionDist([
        html,
        file("assets/index-a1.js", "console.log(1)"),
        file("assets/index-b2.css", font),
        file("assets/all-fonts-e5.css", font),
      ]),
    ).toStrictEqual([
      {
        file: "assets/index-b2.css",
        message: `the entry declares url(/assets/${name}); only basic Latin loads with it`,
      },
    ]);
  });

  it.each([
    "inter-latin-wght-normal-c3.woff2",
    "inter-latin-opsz-normal-c3.woff2",
    "inter-latin-400-normal-c3.woff",
  ])("allows %s, which is basic Latin, in the entry", (name) => {
    expect(
      checkProductionDist([
        html,
        file("assets/index-a1.js", "console.log(1)"),
        file("assets/index-b2.css", `@font-face{src:url(/assets/${name})}`),
      ]),
    ).toStrictEqual([]);
  });

  it("reports an entry bundle over budget", () => {
    const noise = Array.from({ length: entryBudgetBytes }, (_, index) =>
      ((index * 7919) % 65_536).toString(36),
    ).join("");

    const findings = checkProductionDist([
      html,
      file("assets/index-a1.js", noise),
      file("assets/index-b2.css", "a{}"),
    ]);

    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain("over the");
  });
});

describe("checkMockDist", () => {
  it("requires every marker in a mock build", () => {
    expect(
      checkMockDist([
        file("assets/a.js", '"subspace-web-mock-api"'),
        file("mockServiceWorker.js", ""),
      ]).map((finding) => finding.message),
    ).toStrictEqual([
      'the mock build lacks "example.test", so the production scan proves nothing',
    ]);
  });
});
