/**
 * Text tokens reach WCAG AA (4.5:1) against the backgrounds they are drawn
 * on, in both themes. Reads the theme token file itself.
 */
import { describe, expect, it } from "vitest";

import { readProjectFile } from "./shared.ts";

const themeCss = readProjectFile("src/styles/theme.css");

type Tokens = ReadonlyMap<string, string>;

function block(selector: string) {
  const start = themeCss.indexOf(`${selector} {`);
  const end = themeCss.indexOf("}", start);

  if (start === -1 || end === -1) throw new Error(`no ${selector} block`);

  return new Map(
    [
      ...themeCss.slice(start, end).matchAll(/--([\w-]+):\s*(#[\da-f]+);/gu),
    ].map((match) => [match[1] ?? "", match[2] ?? ""]),
  );
}

function channel(value: number) {
  const srgb = value / 255;

  return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string) {
  const [red = 0, green = 0, blue = 0] = [1, 3, 5].map((offset) =>
    Number.parseInt(hex.slice(offset, offset + 2), 16),
  );

  return (
    0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue)
  );
}

function contrast(tokens: Tokens, text: string, background: string) {
  const foreground = tokens.get(text);
  const surface = tokens.get(background);

  if (foreground?.length !== 7 || surface?.length !== 7)
    throw new Error(`--${text} or --${background} is not an opaque #rrggbb`);

  const [light, dark] = [luminance(foreground), luminance(surface)].toSorted(
    (left, right) => right - left,
  );

  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

const surfaces = ["background", "pane", "chrome", "card", "popover", "muted"];

/** Text tokens and the backgrounds they are drawn on. */
const pairs: readonly (readonly [string, string])[] = [
  ...surfaces.flatMap((surface) => [
    ["foreground", surface] as const,
    ["muted-foreground", surface] as const,
    ["strong", surface] as const,
  ]),
  ["foreground", "select"],
  ["strong", "select"],
  ["card-foreground", "card"],
  ["popover-foreground", "popover"],
  ["primary-foreground", "primary"],
  ["secondary-foreground", "secondary"],
  ["accent-foreground", "accent"],
  ["destructive-foreground", "destructive"],
  ["sidebar-foreground", "sidebar"],
  ["sidebar-accent-foreground", "sidebar-accent"],
  ["sidebar-primary-foreground", "sidebar-primary"],
  ["link", "background"],
  ["link-hover", "background"],
  ...["success", "warning", "danger", "info"].flatMap((status) => [
    [`${status}-foreground`, status] as const,
    [status, "background"] as const,
  ]),
  ...["red", "orange", "yellow", "green", "blue", "cyan", "magenta"].map(
    (tone) => [`tone-${tone}`, "background"] as const,
  ),
];

describe.each([
  ["light", block(":root,\n.light")],
  ["dark", block(".dark")],
])("the %s theme", (_name, tokens) => {
  it("defines the same tokens as the other theme", () => {
    expect([...tokens.keys()].toSorted()).toStrictEqual(
      [...block(".dark").keys()].toSorted(),
    );
  });

  it.each(pairs)("--%s on --%s reaches 4.5:1", (text, background) => {
    expect(contrast(tokens, text, background)).toBeGreaterThanOrEqual(4.5);
  });
});
