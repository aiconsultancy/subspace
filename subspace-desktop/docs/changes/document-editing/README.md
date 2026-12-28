# Reading and editing documents in Projects

## Intent

A person can see where a document is used and what became of it, go back to an
earlier revision, archive it, and edit it as a private draft, all in the tab
the document opens in (SUB-229). Two things decide the design: nobody loses
what they typed, and a service without a feature shows no trace of it.

It builds on the [sections and document tabs](../project-document-tabs/README.md)
and the [editing client](../document-editing-client/README.md).

## Spec

### Reading

- **Inspector.** Type, home and last save, then **Used in** with projects
  before issues and each issue's state, then **Revisions** newest first, and
  **Archive…** or **Unarchive** at its end. In a pane without the inspector the
  properties are above the text and the rest is under it.
- **An older revision** opens in the same tab. A notice names it, says what the
  marks show and what restoring does, and has **Restore** and **Back to the
  latest**.
- **Comparison.** One component compares two Markdown texts in one column, for
  revisions and for drafts. What only the older text has is struck through and
  what only the newer has is underlined, each named in a legend. A switch shows
  either text whole. It takes its blocks from the parser of the rich text:
  words are marked in paragraphs and headings, and code, tables and formulas
  show their changed lines. It works off the UI thread and falls back to whole
  blocks where word marks would cost too much, so a text of 200,000 characters
  does not hold the window.
- **Access.** Restore, archive and the type show only to a person whose access
  the app knows allows them. Any other refusal shows in the service's words.
- **Changes by others.** Restore and archive go only to the version the person
  saw when they chose them. If it has changed since, they are refused, and the
  person sees what is new before they try again.
- **Older services.** A Subspace API without the `documents` feature shows the
  text and the revision number as before, and none of the above.

### Editing

- **Edit document** turns the tab into an editor with the title and the
  Markdown editor of issue descriptions. The toolbar says which revision the
  private draft is based on, with **Discard draft…** and **Publish revision**.
  The status bar says whether the draft is saved privately or kept on this
  computer only, and when.
- **Every change goes to disk at once**, in the background, and a key never
  waits for it. The open editor delivers the draft: when typing rests for a
  second, so typing without a pause sends nothing, and again every ten seconds
  until it gets through. An editor that goes with a draft yet to be delivered
  hands it to the client, which goes on in the background until the draft gets
  through, is refused or changes. After the app has quit, the draft goes when
  its document is next opened.
- **The editor owns the draft.** No read, refusal or change of access takes its
  text away. Closing a tab, the window or the app first puts the last text on
  disk. If it cannot be written, the tab stays open and says so, and the app
  names it where it asks before quitting. A change of account closes the tabs,
  and the draft is offered again.
- **Resume.** A document with a draft shows its published text and offers
  **Resume draft**, also when the draft was begun on another device. Resuming
  needs no connection.
- **What went wrong stays on show** until the person types or tries something
  else, although deliveries go on under it.
- **A lost reply** to **Publish revision** leaves the draft as it is. Publishing
  again, or a refresh that finds the text published, ends it without another
  revision, also after the app has started again.
- **An archived document** keeps its draft, on the service too. The editor says
  that the document is archived. Publishing waits until it is unarchived, and so
  does discarding a draft that the service has.
- **A draft that ends in another window** ends here too. Its text stays on show
  as text that is not a draft: closing the tab leaves nothing behind, and
  typing on starts a new draft with it.
- **A newer revision** brings a notice, **Keep my edits** and **Use revision**,
  and the comparison. A draft changed on another device asks in the same way.
  A revision with the draft's own text leaves nothing to ask: the draft ends, as
  its text is published. A draft with other text set aside goes on from the
  revision instead, unless it was sent from here to be published.
- **Neither choice loses the other text.** The text that was not chosen is set
  aside in the draft's file on this computer. A notice offers to go back to it
  or to copy it, until the draft is published or discarded. Text that another
  window stored meanwhile is taken over in the same way.
- **The type** changes at once on the published document, as a draft holds only
  a title and text. It makes no revision.

### Differences from the drawing

- The action reads **Edit document**, as **Edit project** does, and Refresh
  stays in the toolbar in place of a menu that would hold nothing else.
- An older revision can be read while a draft is open. It covers the draft, has
  no **Restore**, and its way back reads **Back to your draft**.
- The notice about text set aside is not drawn. It replaces a second dialog
  before either choice.

## Shared parts

- The Framework gains `feedback::notice`, a notice with a title, a message and
  actions in one even border. It has a gallery sample.
- The Framework gains `issue_state::glyph`, which Issues, Channels and Projects
  now share for the look of an issue's state, and `rich::parse_options` for a
  caller that has to find the blocks the rich text draws.
- Everything else is what other Spaces use: the Markdown editor and its field,
  the rich text, the segmented switch, the dialog frame, the inspector's
  sections, the overflow toolbar and the menus.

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
- [x] The status names the draft on show. Opening a draft counts as busy.
- [x] The palette's Projects commands are unchanged.
- [x] No keys were added. Escape closes the dialogs.
- [x] The type menu reports `modal`, and closes with `dismiss` and when the
      account or its access changes.
- [x] Each section and the older revision have a loading line and an error with
      a way to try again.
- [x] `quit_warnings` names document text that is not on disk and cannot be put
      there, also in another project's tabs and after the sign-in has ended.
      The app reads the warnings before a restart, and before it quits if
      **Confirm before quitting** is on, which it is not at first. Closing the
      window asks nothing.

Settings, data and search

- [x] No settings were added.
- [x] Drafts are stored by the API client, per account, organisation, server and
      document. The Space adds the text set aside to that file.
- [x] Requests and the writes while a person types run off the UI thread and are
      bound to the account and project. What runs on it touches the disk alone:
      the last write before closing, the short read of the draft's file after a
      delivery or before **Resume draft**, and taking over what another window
      stored. The last two have to be one step with typing, or a key in between
      would replace the other window's text.
- [x] Search results still open a project's overview or a milestone.

Agent tools, chat, notifications and other Spaces

- [x] Not applicable because the change adds no tool, context or notification.
      A project or an issue that uses the document opens in its own Space.

Help, diagnostics and tests

- [x] The Projects guide describes uses, revisions, editing and archiving.
- [x] Tests run each step against both kinds of service and an older one, with
      lost connections, refusals, a full disk's error, a second window, another
      device and a change of access.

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

- The document as a private draft. [After](evidence/editing.png) ·
  [Cupertino Light](evidence/editing-light.png) ·
  [Narrow](evidence/editing-narrow.png)

![Editing a draft](evidence/editing-review.png)

- A revision published while the draft was open.
  [After](evidence/conflict.png) ·
  [Cupertino Light](evidence/conflict-light.png) ·
  [Narrow](evidence/conflict-narrow.png)

![A newer revision meets a draft](evidence/conflict-review.png)

- After **Use revision 4**, with the draft's own text kept.
  [After](evidence/kept.png)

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

The captures of reading were taken before the editor was added, and those of
the older revision again after it. Those of editing begin in the same way:

```sh
steps="$open;click:1037,90;wait:4000"
steps+=';click:1000,321;wait:300;type: Ask Ada before you add a part.'
steps+=";click:700,646;wait:300;type: Rui has it.;wait:4000$rest;shot:editing$(narrow editing)"
steps+=";wait:9000;click:798,90;wait:5000$rest;shot:conflict$(narrow conflict)"
steps+=";click:527,201;wait:3500$rest;shot:kept"
make capture OUT=dist/editing STEPS="$steps"
```

During the wait of nine seconds, a request to the capture's own fixture API
published revision 4, as another device would.
