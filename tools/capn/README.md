# Capn

Turn one fixture screenshot, or a before-and-after pair, into a PNG for review.
Capn runs locally with [uv](https://docs.astral.sh/uv/getting-started/installation/)
on macOS, Linux or Windows. It uses the Inter fonts in this checkout and a
pinned Pillow dependency. It does not take screenshots or publish files.

From the repository root, render a card from a JSON spec:

```sh
uv run tools/capn/capn.py path/to/review.json review.png
```

The output must be a new file. Capn never writes into the source PNGs.

## Describe a card

Set a `title` and list the screenshots under `panels`, with an `image` path
for each. Paths are relative to the JSON file. A single panel is a
screenshot; two panels are **Before**, then **After**. The
pair must have the same original dimensions. Capn applies one `crop` and scale
to both. Omit `crop` to show the full screenshot. Use `side-by-side` for narrow
crops and the default `stacked` layout for full windows that would be hard to
read side by side.

Start with a plain comparison. At the size the card will appear in the PR,
can you spot what changed without hunting for it? If so, omit `callouts`.
A new dropdown is usually visible on its own. A small alignment fix in a
full-window capture or several changes in different places may need help.
Use the same closer crop on both panels if it makes the change clear and
keeps enough context.

When you need a callout, prefer a [numbered marker](examples/markers.json)
beside the target. Capn puts its short label in a key below the screenshots.
Use a box when the boundary itself matters, or an arrow when the exact
point would be unclear from a nearby marker.

Set `background` to a `#RRGGBB` colour and use up to four callouts per panel.
Each callout has a short `label`:

| Kind | Fields |
| --- | --- |
| `number` | `at: [x, y]` anchors a numbered circle. `number` is unique within the card, from 1 to 99. `placement` is `margin` by default or `overlay`. |
| `arrow` | `at: [x, y]` points to the edge of the changed element. Capn angles successive arrows in opposite directions where space permits. |
| `box` | `rect: [left, top, right, bottom]` outlines the changed region and adds a leader. |

Callout coordinates are pixels measured from the top-left of the **cropped
image**, before scaling. The top-level `crop` uses the original PNG's pixels
and excludes its right and bottom edges. The panel's `rail` is `right` by
default or `below`. Put the rail below a wide, shallow strip such as a toolbar.

Use the default margin placement when the marker still clearly identifies
the target. If the margin is too far away, place an overlay marker in clear
space near the target. Keep markers off text and controls. Margin markers have
a muted fill; overlay markers use red or yellow. Any callout can set `color`
to override its fill. Capn picks black or white for the number based on contrast.

Open the result at PR size and check that each marker and its key identify
the right target. If the image is busy, use a closer matching crop or split
the callouts across cards. See
[UI change evidence](../../subspace-desktop/AGENTS.md#ui-change-evidence) for
what to keep and embed in the PR.

## Name the evidence

A spec can also say which issue evidence its card belongs to, with three
optional keys that Capn itself ignores:

| Key | What it holds |
| --- | --- |
| `issue` | The issue's key, such as `NAV-12`. |
| `pullRequest` | The pull request's `https://` URL. |
| `commit` | The commit the captures were taken from, 7 to 64 hexadecimal characters. |

The Subspace plugin's `subspace_evidence.mjs add --spec review.json` reads
them with the card's `title` and `description`, which become the evidence
entry's title and note. See the
[`subspace-evidence` skill](../../agent-skills/skills/subspace-evidence/SKILL.md).

## Test

```sh
uv run tools/capn/test_capn.py
```
