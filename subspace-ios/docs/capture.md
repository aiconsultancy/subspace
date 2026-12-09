# Capturing UI screenshots for review

Every pull request that changes what the iOS app displays must show each changed
screen on both **iPhone** and **iPad** (landscape), using fixture data only
(selected via launch arguments — never real hosts, names, tokens or
credentials).

## Take screenshots

From `subspace-ios/`:

```sh
make capture OUT=../docs/changes/<slug>/evidence
```

Options:

- `ONLY=<filter>` — run one capture class (`ONLY=LaunchCaptureTests`) or one
  test method (`ONLY=test_capture_launch_shell`).
- `APPEARANCE=dark` — capture in dark appearance instead of the default `light`.
- `IPHONE_DEVICE='iPhone 17 Pro'` / `IPAD_DEVICE='iPad Pro 13-inch (M5)'` —
  override the fixed simulator names.

The script ([`scripts/capture.py`](../scripts/capture.py)) applies fixed status
bar overrides (`9:41`, full battery, 4 cellular bars, 3 Wi-Fi bars), runs the
`Capture` test plan on both simulators, exports attachments with `xcresulttool`,
names them `<device>-<shot>.png` (`iphone` or `ipad`), and downscales any image
wider than 1600 px with `sips`.

## Add a capture test

Add a `CaptureTestCase` subclass under `SubspaceUITests/Captures/` with methods
named `test_capture_*` and call `shot("<name>")`. `CaptureTestCase` skips itself
unless `SUBSPACE_CAPTURE=1` is set by `make capture`, so capture tests stay out
of the `Unit` and `Smoke` test plans.

## Prepare PR evidence with Capn

From the repository root, render review cards from the PNGs under
`docs/changes/<slug>/evidence/`:

```sh
uv run tools/capn/capn.py docs/changes/<slug>/evidence/review.json docs/changes/<slug>/evidence/review.png
```

Keep the JSON spec beside the evidence so cards can be regenerated. Check each
card and source PNG at PR size before committing, and embed them in the pull
request description with commit-pinned `?raw=true` URLs (for example
`https://github.com/aiconsultancy/subspace/blob/<sha>/docs/changes/<slug>/evidence/review.png?raw=true`).
See [the Capn guide](../../tools/capn/README.md) for layout and callout rules.
