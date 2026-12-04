/**
 * Tailwind 4 focus outlines. `outline-none` and `outline-hidden` leave the
 * outline style at none or a transparent outline, so a class list that adds
 * `focus-visible:outline-N` must also set `focus-visible:outline-solid`, or
 * the focus ring never shows. Checked per string literal, which is where a
 * class list lives.
 */
import { lineAt } from "./shared.ts";

import type { Finding } from "./shared.ts";

export const focusScope = {
  include: ["src/**/*.{ts,tsx}"],
  exclude: ["src/lib/api/generated/**", "src/routeTree.gen.ts"],
};

const stringLiteral =
  /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/gu;

function hasClass(classes: readonly string[], pattern: RegExp) {
  return classes.some((name) => pattern.test(name));
}

/** True when a class list hides the outline and then sizes it on focus. */
export function missesSolidOutline(classList: string) {
  const classes = classList.split(/\s+/u);

  return (
    hasClass(classes, /^outline-(?:none|hidden)$/u) &&
    hasClass(classes, /^focus-visible:outline(?:-\d+)?$/u) &&
    !classes.includes("focus-visible:outline-solid")
  );
}

export function findFocusOutlineGaps(path: string, text: string): Finding[] {
  return [...text.matchAll(stringLiteral)].flatMap((match) =>
    missesSolidOutline(match[0].slice(1, -1))
      ? [
          {
            file: path,
            line: lineAt(text, match.index),
            message:
              "outline-none/outline-hidden with focus-visible:outline-N needs focus-visible:outline-solid",
          },
        ]
      : [],
  );
}
