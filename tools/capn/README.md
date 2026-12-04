# Capn

Turn one fixture screenshot, or a before-and-after pair, into a PNG for review.
Capn runs locally with [uv](https://docs.astral.sh/uv/getting-started/installation/)
on macOS, Linux or Windows. It uses the Inter fonts in this checkout and a
pinned Pillow dependency. It does not take screenshots or publish files.

From the repository root, render the example:

```sh
uv run tools/capn/capn.py tools/capn/examples/decision.json comparison.png
```

The output must be a new file. Capn never writes into the source PNGs.

## Describe a card

Copy [the decision example](examples/decision.json) and replace its title,
description and screenshots. Paths in the spec are relative to the JSON file.
A single panel is a screenshot; two panels are **Before**, then **After**. The
pair must have the same original dimensions. Capn applies one `crop` and scale
to both. Omit `crop` to show the full screenshot. Use `side-by-side` for narrow
crops and the default `stacked` layout for full windows that would be hard to
read side by side.

Set `background` to a `#RRGGBB` colour and use up to four callouts per panel.
Each callout has a short `label`:

| Kind | Fields |
| --- | --- |
| `arrow` | `at: [x, y]` points to the edge of the changed element. Capn angles successive arrows in opposite directions where space permits. |
| `box` | `rect: [left, top, right, bottom]` outlines the changed region and adds a leader. |
| `number` | `at: [x, y]` anchors a numbered circle. `number` is unique within the card, from 1 to 99. `placement` is `margin` by default or `overlay`. |

Callout coordinates are pixels measured from the top-left of the **cropped
image**, before scaling. The top-level `crop` uses the original PNG's pixels
and excludes its right and bottom edges. The panel's `rail` is `right` by
default or `below`. Put the rail below a wide, shallow strip such as a toolbar.

Use [numbered markers](examples/markers.json) when arrows would cross controls
or each other. Each number has one spot. Margin markers sit beside the target
and use a muted fill. Overlay markers use red or yellow. A separate text key
below the screenshots pairs each number and label with a matching colour
swatch. Any callout can set `color` to override
its fill. Capn picks black or white for the number based on contrast. Don't put
an overlay marker over text or a control you want readers to compare.

Open the result and check targets, angles and labels at PR size. If the image
is busy, use a closer matching crop or split the callouts across cards. See
[UI change evidence](../../subspace-desktop/AGENTS.md#ui-change-evidence) for
what to keep and embed in the PR.

## Test

```sh
uv run tools/capn/test_capn.py
```
