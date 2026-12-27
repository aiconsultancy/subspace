import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

/** A project file's text. */
function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

/** The `--background` colour a theme's class sets in the stylesheet. */
function stylesheetBackground(theme: "dark" | "light"): string | undefined {
  return new RegExp(
    String.raw`^\.${theme} \{[^}]*?--background: (#[0-9a-f]{6});`,
    "mu",
  ).exec(read("src/styles/theme.css"))?.[1];
}

/** The theme colours the start-up script gives the browser, dark then light. */
function startUpColours(): string[] {
  return (
    /theme === "dark" \? "(#[0-9a-f]{6})" : "(#[0-9a-f]{6})"/u
      .exec(read("public/theme-init.js"))
      ?.slice(1) ?? []
  );
}

describe("the start-up theme colours", () => {
  it("match the stylesheet's backgrounds", () => {
    expect(startUpColours()).toStrictEqual([
      stylesheetBackground("dark"),
      stylesheetBackground("light"),
    ]);
  });

  it("match the manifest's, which are the default theme's", () => {
    expect(JSON.parse(read("public/manifest.webmanifest"))).toMatchObject({
      theme_color: stylesheetBackground("dark"),
      background_color: stylesheetBackground("dark"),
    });
  });
});
