# Read the first page of issue relations

## Intent

Show linked issues when an issue opens across supported Subspace API versions.

## Contract

Issue detail returns the first 20 visible relations, with a continuation cursor
for the existing relations route. It also reports the current reader's
subscription state and whether that reader made an explicit choice.

Desktop uses the embedded page when present. If an older server leaves it
out, desktop requests the first page from the relations route. A failed
fallback leaves the issue available. The relation panel uses its existing
layout and paging controls.

## Checks

API tests check the embedded page against the dedicated route, cursor
continuation, empty pages and viewer-specific subscription states. Desktop
client tests cover fallback retry and retaining different relation kinds to the
same issue during paging and live refresh.

## Capture

A fixture that omits embedded relations and refuses the dedicated read used to
show an empty list. The inspector now shows the failed read and offers Retry.

- [Before](evidence/before.png)
- [After](evidence/after.png)

From the desktop directory:

```sh
CAPTURE_RELATIONS_UNAVAILABLE=1 \
  CAPTURE_STATE='{"app.dashboard":"issues","app.window":"[40,40,1440,900]"}' \
  make capture OUT=dist/capture \
  STEPS='wait:5000;click:510,326;key:enter;wait:2500;shot:issue'
```
