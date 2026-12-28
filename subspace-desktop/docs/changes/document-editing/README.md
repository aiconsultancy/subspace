# Reading documents in Projects

## Intent

A person can see where a document is used and what became of it, go back to an
earlier revision and archive it, all in the tab the document opens in
(SUB-229). A service without a feature shows no trace of it. Editing follows.

It builds on the [sections and document tabs](../project-document-tabs/README.md)
and the [editing client](../document-editing-client/README.md).

## Spec

- **Inspector.** Type, home and last save, then **Used in** with projects
  before issues and each issue's state, then **Revisions** newest first, and
  **Archive…** or **Unarchive** at its end. In a pane without the inspector the
  properties are above the text and the rest is under it.
- **An older revision** opens in the same tab. A notice names it, says what the
  marks show and what restoring does, and has **Restore** and **Back to the
  latest**.
- **Comparison.** One component compares two Markdown texts in one column. What
  only the older text has is struck through and what only the newer has is
  underlined, each named in a legend. A switch shows either text whole. It
  takes its blocks from the parser of the rich text: words are marked in
  paragraphs and headings, and code, tables and formulas show their changed
  lines. It works off the UI thread and falls back to whole blocks where word
  marks would cost too much, so a text of 200,000 characters does not hold the
  window.
- **Access.** Restore and archive show only to a person whose access the app
  knows allows them. Any other refusal shows in the service's words.
- **Changes by others.** Restore and archive go only to the version the person
  saw when they chose them. If it has changed since, they are refused, and the
  person sees what is new before they try again.
- **Older services.** A Subspace API without the `documents` feature shows the
  text and the revision number as before, and none of the above.

### Difference from the drawing

Refresh stays in the toolbar in place of a menu that would hold nothing else.

## Shared parts

- The Framework gains `feedback::notice`, a notice with a title, a message and
  actions in one even border. It has a gallery sample.
- The Framework gains `issue_state::glyph`, which Issues, Channels and Projects
  now share for the look of an issue's state, and `rich::parse_options` for a
  caller that has to find the blocks the rich text draws.
- Everything else is what other Spaces use: the rich text, the segmented
  switch, the dialog frame and the inspector's sections.

## Board checklist: projects

Identity and registration

- [x] ID, title, description, icon, descriptor and registration are unchanged.
- [x] `RETAIN_WHEN_DISABLED` is not applicable because the Space owns no process.

Layout and UI

- [x] Actions end the toolbar, one of them the main one, and the selection's
      detail is in the inspector.
- [x] The content keeps the shared text edge and reading width.
- [x] The tab strip and both dock headers end on one line.
- [x] The docks are unchanged.
- [x] The captures below were compared with the shell anatomy and the drawing.
- [x] `ListDashboard` is not applicable because Projects shows pages, not one list.
- [x] Shared components only. The new Framework part has a gallery sample.
- [x] The status and busy state are unchanged.
- [x] The palette's Projects commands are unchanged.
- [x] No keys were added. Escape closes the dialogs.
- [x] Each section and the older revision have a loading line and an error with
      a way to try again.
- [x] `quit_warnings` is not applicable because nothing is typed here.

Settings, data and search

- [x] No settings were added.
- [x] Reads and writes run off the UI thread and are bound to the account and
      project.
- [x] Search results still open a project's overview or a milestone.

Agent tools, chat, notifications and other Spaces

- [x] Not applicable because the change adds no tool, context or notification.
      A project or an issue that uses the document opens in its own Space.

Help, diagnostics and tests

- [x] The Projects guide describes uses, revisions and archiving.
- [x] Tests run each step against both kinds of service and an older one, with
      refusals.

## Captures

Captured on macOS with `make capture` and the shared
[sample data](../../capture.md#sample-data), in Twilight Two at 1440 by 900
unless a link says otherwise. Narrow is 390 by 800.

- A document with its uses and revisions in the inspector.
  [Before](../project-document-tabs/evidence/document-after.png) ·
  [After](evidence/document.png), taken with the
  [layout's steps](../project-document-tabs/README.md#captures). The document
  of the captures below, with three revisions:
  [Twilight Two](evidence/reading.png) ·
  [Cupertino Light](evidence/reading-light.png) ·
  [Narrow](evidence/reading-narrow.png)

![An open document, before and after](evidence/document-review.png)

- An older revision with what changed since.
  [After](evidence/revision.png) ·
  [Cupertino Light](evidence/revision-light.png) ·
  [Narrow](evidence/revision-narrow.png)

![An older revision](evidence/revision-review.png)

```sh
export CAPTURE_SAMPLE_DATA=1 CAPTURE_THEME="Twilight Two"
export CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,1440,900]"}'
narrow() { echo ";resize:390,800;wait:2500;shot:$1-narrow;resize:1440,900;wait:2000"; }
rest=';move:900,780;wait:500'
open='wait:12000;click:124,287;wait:3500;click:97,255;wait:3000;click:400,391;wait:4000'
steps="$open$rest;shot:reading"
steps+=";click:1270,444;wait:4000$rest;shot:revision$(narrow revision)"
steps+=";click:1270,414;wait:1500$(narrow reading)"
make capture OUT=dist/reading STEPS="$steps"
```

In Cupertino Light the rows and buttons sit a few points higher or lower.
