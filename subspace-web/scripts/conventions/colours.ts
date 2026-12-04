/**
 * No hard-coded colours outside the theme token file: no hex or colour
 * function literals, no named colours in CSS, and no Tailwind palette
 * classes such as `bg-zinc-800`. Components use semantic tokens only.
 */
import { lineAt } from "./shared.ts";

import type { Finding } from "./shared.ts";

/** The one file that may hold colour values. */
export const themeTokenFile = "src/styles/theme.css";

export const colourScope = {
  include: ["index.html", "src/**/*.{ts,tsx,css}"],
  exclude: [
    themeTokenFile,
    "src/lib/api/generated/**",
    "src/routeTree.gen.ts",
    // Fixtures hold colours as data (label colours the API stores).
    "src/mocks/fixtures/**",
  ],
};

const hex = /#(?:[\da-f]{8}|[\da-f]{6}|[\da-f]{3,4})\b/giu;

const colourFunction =
  /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(\s*[\d.]/giu;

const palette = [
  "slate",
  "gray",
  "zinc",
  "neutral",
  "stone",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
  "mauve",
  "olive",
  "mist",
  "taupe",
].join("|");

const utilities = [
  "accent",
  "bg",
  "border(?:-[blrtxyse])?",
  "caret",
  "decoration",
  "divide",
  "fill",
  "from",
  "inset-ring",
  "inset-shadow",
  "outline",
  "placeholder",
  "ring",
  "ring-offset",
  "shadow",
  "stroke",
  "text",
  "to",
  "via",
].join("|");

const paletteClass = new RegExp(
  `(?<![\\w-])(?:[\\w-]+:)*(?:${utilities})-(?:(?:${palette})-\\d{2,3}|white|black)(?:\\/\\d+)?(?![\\w-])`,
  "gu",
);

/** CSS named colours other than `transparent` and `currentColor`. */
const namedColours = new Set(
  `aliceblue antiquewhite aqua aquamarine azure beige bisque black
  blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse
  chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan
  darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta
  darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen
  darkslateblue darkslategray darkslategrey darkturquoise darkviolet
  deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite
  forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green
  greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender
  lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon
  lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue
  lightyellow lime limegreen linen magenta maroon mediumaquamarine
  mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream
  mistyrose moccasin navajowhite navy oldlace olive olivedrab orange
  orangered orchid palegoldenrod palegreen paleturquoise palevioletred
  papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red
  rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell
  sienna silver skyblue slateblue slategray slategrey snow springgreen
  steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke
  yellow yellowgreen`.split(/\s+/u),
);

const cssDeclaration = /(?<property>[\w-]+)\s*:\s*(?<value>[^;{}]+)/gu;

function matches(text: string, pattern: RegExp) {
  return [...text.matchAll(pattern)].map((match) => ({
    offset: match.index,
    value: match[0],
  }));
}

function namedColourFindings(path: string, text: string): Finding[] {
  const findings: Finding[] = [];

  for (const match of text.matchAll(cssDeclaration)) {
    const { property = "", value = "" } = match.groups ?? {};

    if (property.startsWith("--")) continue;

    const words = value.toLowerCase().match(/[a-z]+/gu) ?? [];
    const named = words.find((word) => namedColours.has(word));

    if (named !== undefined)
      findings.push({
        file: path,
        line: lineAt(text, match.index),
        message: `named colour "${named}" in ${property}; use a theme token`,
      });
  }

  return findings;
}

/** Colour literals and palette classes in one file. */
export function findColourLiterals(path: string, text: string): Finding[] {
  const literal = [...matches(text, hex), ...matches(text, colourFunction)].map(
    ({ offset, value }): Finding => ({
      file: path,
      line: lineAt(text, offset),
      message: `colour literal "${value}"; use a theme token from ${themeTokenFile}`,
    }),
  );

  const classes = matches(text, paletteClass).map(
    ({ offset, value }): Finding => ({
      file: path,
      line: lineAt(text, offset),
      message: `palette class "${value}"; use a semantic token class`,
    }),
  );

  const named = path.endsWith(".css") ? namedColourFindings(path, text) : [];

  return [...literal, ...classes, ...named];
}
