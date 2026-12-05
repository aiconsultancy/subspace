# Annotated PR screenshots

Subtle UI changes can be hard to spot in a full window capture. Capn lets an
agent label what changed without drawing arrows by hand or writing a new
script for each PR. It is a standalone tool for preparing review evidence,
not part of the application, installer or release build.

The agent still captures the actual app with fictional data. It inspects the
PNGs, supplies a matching crop and callout targets, then checks the rendered
card. The original captures remain available for review.

## Examples

![A before-and-after decision inspector with angled arrows to the reviewer and Change assignment action](../../../../tools/capn/examples/decision.png)

![A toolbar with one bright spot for Wrap, one muted spot for Info and a separate text key](../../../../tools/capn/examples/markers.png)

These cards use existing fixture captures. Reproduce them with
[`tools/capn`](../../../../tools/capn/README.md) and the decision and marker
specs there. The helper's CLI tests cover matched crop and scale, the width cap,
callout rendering, invalid input and protection against replacing a PNG.
