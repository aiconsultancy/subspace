# Faster first frame

## Intent

Show the Framework shell sooner when an app starts.

## Spec

- Build the Theme Designer when it first opens. Keep its entity for subsequent
  opens and preserve its preview, cancellation, and save behaviour.
- Share one installed-font list across theme role resolution and group heading
  font selection for each application of a theme. Read the platform list afresh
  on the next application.

## Delivery

On a macOS ARM64 debug fixture build, the time from Rust `main` to the first
GPUI frame callback fell as follows. This callback is a proxy for first
presentation, rather than an observation of pixels on the display.

| Fixture | Before | After |
| --- | ---: | ---: |
| Fresh profile | 1,066 ms | 693 ms |
| Issues, API reachable | 1,081 ms | 652 ms |
| Issues, API unreachable | 1,056 ms | 642 ms |
| Issues, delayed membership response | 1,061 ms | 645 ms |

The unopened Theme Designer accounted for 320–339 ms. Theme application fell
from 163–171 ms to 82–87 ms. Creating all registered Space views took less than
5 ms, so their creation and data loading keep their existing lifecycle.

In a separate run that drew the fixture window every 100 ms, the Issues list
first rendered by 782 ms from `main`, 126 ms after the frame callback. The
offline fixture reached its frame callback without loading any issues.

A newly copied capture bundle spent 3.5–3.8 seconds before Rust `main`; the
same candidate bundle reached `main` in 103 ms on relaunch and reached its
first frame callback in 687 ms from launch. These are fixture measurements;
the signed release and Dock animation were not measured.

## Tasks

- [x] Measure the first frame separately from Space content.
- [x] Defer the Theme Designer and reuse the installed-font list.
- [x] Compare the first-frame timings with the same fixture conditions.
