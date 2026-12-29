# Review before publication

## Intent

People can review a proposed revision without changing what readers see.
A private draft stays private until its author chooses to share a copy.

## Spec

- Projects reads the shared draft when the home requires review and the
  service advertises `documentReviews`. Selecting **Share draft** snapshots
  the editor. Autosave continues to keep later edits private.
- A request identifies one numbered draft. The reviewer compares the title
  and Markdown with the published revision, then publishes that copy or
  requests changes with feedback and an optional quote.
- Refresh reads the current state. A new draft needs a new request.
  A stale or refused decision leaves publication to the server.
- Imported Markdown links in the form `/documents/<uuid>` open the published
  page. Query strings and fragments are ignored.

## Delivery

The API client owns the capability and transport. The document tab owns the
comparison and pending feedback. It uses the revision comparison, private
editor and project request scope already in Projects. The Framework lets the
reader handle a document link without losing the source map for comments.

## Board checklist: projects

- [x] Keep the existing Space identity, toolbar, dock layout and navigation.
- [x] Use the shared comparison, fields, buttons and theme colours.
- [x] Read and write in the background, scoped to the current account and
      project. Check versions again at the service.
- [x] Keep the existing experience on services without the capability.
- [x] Update [Projects help](../../../spaces/projects/help.md) and test the
      capability, request bodies, comparisons and document links.

## Captures

Shared sample data on macOS, with a 1440 by 900 window. The Mobile release
plan moves the trial from 15 to 22 January.

[Published page](evidence/before.png) and [review comparison](evidence/compare.png)

![Changed date and review actions](evidence/compare-review.png)

[Review request](evidence/reader.png)

![Shared draft beside the published revision](evidence/reader-review.png)

[Narrow comparison](evidence/narrow.png) and [review actions](evidence/actions.png)

![Review in a narrow pane](evidence/narrow-review.png)

From the Desktop directory, use the same command on the base commit through
`shot:reader` for the published page, then on this branch for all four states.

```sh
export CAPTURE_SAMPLE_DATA=1
export CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,1440,900]"}'
make capture CAPTURE_THEME="Twilight Two" OUT=dist/document-reviews STEPS='wait:8500;click:100,190;wait:2800;move:960,765;wait:450;shot:reader;click:492,188;wait:1600;move:960,765;wait:550;shot:compare;resize:390,800;wait:1600;shot:narrow;scroll:155,565,-1000;wait:1250;shot:actions'
```
