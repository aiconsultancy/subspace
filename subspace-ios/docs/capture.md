# Capturing UI screenshots for review

Every pull request that changes what the iOS app displays must show each changed
screen on both **iPhone** and **iPad** (landscape), using fixture data only
(selected via launch arguments — never real hosts, names, tokens or
credentials).

Take the names, keys and text of a new fixture from the shared
[sample data](../../subspace-web/docs/sample-data.md), so that every client's
screenshots show the same project. The app's older fixtures have records of
their own: bring one into line with the shared data when you change its screen.

## Prerequisites

Capture needs macOS with the Xcode tools, plus Node 22 or later, Git and uv
(for Capn). Check them first with the preflight, which checks locally, never
signs in and never installs anything. With the skills installer:

```sh
node ~/.subspace/bin/subspace_evidence.mjs doctor --capture ios
```

The [`subspace-evidence` skill](../../agent-skills/skills/subspace-evidence/SKILL.md)
gives the plugin and deployment-kit forms and the steps for the evidence.

## Take screenshots

From `subspace-ios/`:

```sh
make capture OUT=docs/changes/<slug>/evidence/after
```

Keep the two states in separate folders beside their Capn specs and cards:

```text
subspace-ios/docs/changes/<slug>/evidence/before/   captures from origin/main, review.json, review.png
subspace-ios/docs/changes/<slug>/evidence/after/    captures from this branch, review.json, review.png
```

Options:

- `ONLY=<filter>` — run one capture class (`ONLY=LaunchCaptureTests`) or one
  test method (`ONLY=test_capture_launch_shell`).
- `APPEARANCE=light` — capture in light appearance instead of the default `dark`.
The script ([`scripts/capture.py`](../scripts/capture.py)) applies fixed status
bar overrides (`9:41`, full battery, 4 cellular bars, 3 Wi-Fi bars), runs the
`Capture` test plan on both simulators, exports attachments with `xcresulttool`,
names them `<device>-<shot>.png` (`iphone` or `ipad`), and downscales any image
wider than 1600 px with `sips`. It creates or reuses the dedicated
`Subspace Capture iPhone` and `Subspace Capture iPad` simulators and uninstalls
the app before each run. Because those two capture simulators are shared across
all worktrees on the host, parallel lanes must serialise `make capture` under
one host-wide lock file (`/tmp/subspace-ios-capture.lock`, for example
`lockf -k /tmp/subspace-ios-capture.lock make capture OUT=...`). Both devices'
screenshots are staged in a temporary folder on `OUT`'s volume, beside `OUT`
rather than inside it, then added to `OUT` only when both succeed. A capture
never overwrites a file. It refuses to start when `OUT` already holds an
`iphone-*.png` or `ipad-*.png` file, comparing names ignoring case, and checks
again just before it adds the files. Each file is linked into place, which
fails if the name is taken. If that happens, the run removes only the files it
created, keeps the staged screenshots and reports their folder. Move existing
screenshots away before a capture. Other files in `OUT`, such as Capn specs and
cards, are allowed.
Do not use these simulators for personal data. Each shot checks fixture mode and the iPad window's landscape
orientation. The exporter strips PNG EXIF metadata, rotates an iPad image to
landscape only when it arrives portrait (the angle comes from the orientation the
test reports), and rejects images with the wrong dimensions for their device.

For an existing UI, capture before and after in the same appearance into the
`before/` and `after/` folders shown above. Obtain the before images from an
`origin/main` build; if it predates the capture tool, use a suitable
fixture-only capture setup in a separate authorised checkout. Keep both source
images alongside the review card.

## Add a capture test

Add a `CaptureTestCase` subclass under `SubspaceUITests/Captures/` with methods
named `test_capture_*` and call `shot("<name>", app: app)`. Add the class to
`TestPlans/Capture.xctestplan`'s selected tests. Capture classes must stay out
of Smoke's `selectedTests`.
`CaptureTestCase` skips itself
unless `SUBSPACE_CAPTURE=1` is set by `make capture`, so capture tests stay out
of the `Unit` and `Smoke` test plans.

## Prepare PR evidence with Capn

From the repository root, render a review card from the PNGs in one state's
folder, `subspace-ios/docs/changes/<slug>/evidence/before/` or `.../after/`:

```sh
uv run tools/capn/capn.py subspace-ios/docs/changes/<slug>/evidence/after/review.json subspace-ios/docs/changes/<slug>/evidence/after/review.png
```

Keep each JSON spec beside its captures so cards can be regenerated. Open and
visually inspect every exported PNG and review card at PR size before committing
(confirming upright orientation, the requested appearance (dark by default) and
layout — reporting dimensions or exit status alone is not verification). Under **Screenshots**, embed
the cards and link to their source captures with commit-pinned URLs (for example
`https://github.com/aiconsultancy/subspace/blob/<sha>/subspace-ios/docs/changes/<slug>/evidence/after/review.png?raw=true`).
See [the Capn guide](../../tools/capn/README.md) for layout and callout rules.

Add the same cards to the tracker issue the pull request closes or refers to,
as one evidence entry for that pull request with its URL, head commit and
checks, before the issue is completed. When the head moves or cards are
retaken, edit that entry rather than adding another. Cards go on the issue
only as evidence, never as attachments or pasted into a comment or the
description. A change with nothing to show records its checks and their
results in the entry instead. Nothing checks image content for private
terms, so capture fixture data only.
