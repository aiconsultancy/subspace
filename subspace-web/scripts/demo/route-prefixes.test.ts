import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { routePrefixes } from "./route-prefixes.ts";

describe("routePrefixes", () => {
  it("lists each page's first segment once, in order", () => {
    const tree = `export interface FileRoutesByFullPath {
      "/": typeof IndexRoute
      "/sign-in": typeof SignInRoute
      "/issues/$issueKey": typeof IssueRoute
      "/issues": typeof IssuesRoute
    }
    export interface FileRoutesByTo { "/elsewhere": typeof Other }`;

    expect(routePrefixes(tree)).toStrictEqual(["issues", "sign-in"]);
  });

  it("covers the real route tree's main pages", () => {
    const tree = readFileSync(
      new URL("../../src/routeTree.gen.ts", import.meta.url),
      "utf8",
    );

    expect(routePrefixes(tree)).toStrictEqual(
      expect.arrayContaining([
        "admin",
        "channels",
        "decisions",
        "documents",
        "inbox",
        "issues",
        "projects",
        "sign-in",
        "trackers",
      ]),
    );
  });

  it("stops the build when the tree has no pages", () => {
    expect(() => routePrefixes("export {}")).toThrow(
      "The generated route tree lists no page addresses.",
    );
  });
});
