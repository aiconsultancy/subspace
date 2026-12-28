# Project sections in the navigator and documents in tabs

## Intent

Projects follows the workspace shell the other Spaces use. Its sections are
navigator rows, the tab strip names what is open, and a document can stay
open while its reader looks at the list or another section. Editing,
revisions and the other document work of SUB-229 build on this layout.

## Spec

- **Navigator.** Each project is a row. The open project lists **Overview**,
  **Milestones**, **Documents** and **Project evidence** under it, and a
  click on its own row folds them. This replaces the toolbar's page buttons,
  and with them the departure from design-guide rule 6 that
  [Project evidence](../project-evidence/README.md) recorded. Project
  evidence is listed only once the service has shown that it keeps it.
- **View menu.** The toolbar starts with a menu named after the section while
  the navigator does not list the sections: hidden, at the top (where it is
  one strip of projects), or held back by a narrow window. While the navigator
  does not show at all, the menu lists the projects after the sections.
- **Last section.** A project opens at the section, and with the document
  tabs, it was left with. This lasts only while the app runs, by design: they
  are kept in memory for the account and dropped when the app closes, or when
  the account or its access changes. Nothing is stored.
- **Document tabs.** The first tab is the section. Each document opens in its
  own tab after it, from the list, from Recent documents and from a return
  link. Opening one again goes to its tab. **Back** and the first tab show the
  section where it was scrolled to and keep the document's tab; closing the
  tab does the same and drops it. A milestone stays a page over its section.
- **Reads.** A document is read each time its tab is shown, so a tab does not
  keep text the service has replaced or now refuses. The text on show stays
  until the reply. A refusal removes it; a passing fault keeps it.
- **Room.** The tab strip never scrolls. Titles are cut to the room each tab
  has, and documents that still do not fit go to a menu at the strip's end.
  The strip and both docks fit the width the Space is drawn in, so they also
  make way for Chat beside it.
- **Toolbar.** Each side keeps to one line under the tab strip, and Back and
  the view menu keep their width before them. The evidence filters lead, after
  the initiative. An open document shows a breadcrumb: the project, then
  Documents.
- **Inspector.** An open document shows its type, revision and, where the
  recent documents read has supplied it, when it was last edited. The clients
  do not supply a document's home or author yet, so neither is shown.
- **Documents list.** Project and issue documents share the row of the
  overview's Recent documents, a title over its type and revision, cut to the
  row's width. An issue document's row ends with its issue. The list's
  actions wrap. Nothing runs off a pane 320 points wide.

A document whose revision changed after the list was read opens at its latest
revision, by design, and its properties name that revision. It used to refuse
to open.

The captures showed a fault that was there before: once an evidence
screenshot loaded, its tile swapped between the image and a file card on
every frame. The tile now keeps its image.

## Shared parts

The Framework gained what the layout needed: `NavRow::expanded` for a row with
rows of its own, `Toolbar::one_line` and `Toolbar::fixed`, and
`workspace::Docks`, the narrow-window rule Issues had to itself.

## Board checklist: projects

Identity and registration

- [x] ID, title, description, icon, descriptor and registration are unchanged.
- [x] `RETAIN_WHEN_DISABLED` is not applicable because the Space owns no process.

Layout and UI

- [x] Sections are in the navigator, what is open is in the tab strip, the
      initiative and filters lead the toolbar and actions end it, and the
      selection's detail is in the inspector.
- [x] The content keeps the shared text edge and reading width.
- [x] The tab strip and both dock headers end on one line.
- [x] At the top, the navigator is one strip of projects and the view menu
      holds the sections.
- [x] Both docks go through `workspace::Docks`, are reported by
      `Dashboard::docks` and switched by `Dashboard::toggle_dock`.
- [x] The captures below were compared with the shell anatomy.
- [x] `ListDashboard` is not applicable because Projects shows pages, not one list.
- [x] Shared components only. The new Framework parts have gallery samples.
- [x] Status, badge and busy are unchanged. A document's read counts as busy.
- [x] The palette's Projects commands are unchanged.
- [x] No keys were added.
- [x] The view menu and the documents menu report `modal`, and close with
      `dismiss` and when the account or its access changes.
- [x] A document shows its loading line, and an error with **Reload**.
- [x] `quit_warnings` is not applicable because reading starts nothing.

Settings, data and search

- [x] Settings are unchanged. The dock choices keep the `projects.inspector`
      preference and add `projects.navigator`.
- [x] Open documents are kept in memory for the session and not stored.
- [x] Reads run off the UI thread and are bound to the account and project.
- [x] Search results still open a project's overview or a milestone.

Agent tools, chat, notifications and other Spaces

- [x] Not applicable because the change adds no tool, context, notice or
      contract. Return links gain a `document` place.

Help, diagnostics and tests

- [x] The Projects guide describes the sections, the view menu and the tabs.
- [x] A refused read removes the document's text. After a passing fault the
      text stays, under the error.
- [x] Headless tests cover the navigator rows, the view menu, the tabs, return
      links, a panel beside the Space, and a 320-point window at the smallest
      and largest icon buttons.

## Captures

Captured on macOS with `make capture` and the shared
[sample data](../../capture.md#sample-data), in Twilight Two at 1440 by 900.
The before captures are `main` with the same data.

- The navigator holds the sections, and the pane has a tab strip.
  [Before](evidence/sections-before.png) · [After](evidence/sections-after.png)

![Project sections, before and after](evidence/sections-review.png)

- A document opens in its own tab, with its breadcrumb in the toolbar and its
  properties in the inspector. [Before](evidence/document-before.png) ·
  [After](evidence/document-after.png) ·
  [Cupertino Light](evidence/document-light.png)

![An open document, before and after](evidence/document-review.png)

- With the navigator hidden, the view menu lists the sections and the projects.
  [After](evidence/view-menu.png)

![The view menu](evidence/view-menu-review.png)

- Project evidence, with its filters after the initiative. The before capture
  has the fault above and caught the file cards.
  [Before](evidence/evidence-before.png) · [After](evidence/evidence-after.png)

![Project evidence, before and after](evidence/evidence-review.png)

- Issue documents, in the same row as project documents.
  [Before](evidence/issue-documents-before.png) ·
  [After](evidence/issue-documents-after.png) ·
  [Cupertino Light](evidence/issue-documents-light.png)

![Issue documents, before and after](evidence/issue-documents-review.png)

- A window 390 points wide. [Before](evidence/narrow-before.png) ·
  [After](evidence/narrow-after.png)

![A narrow window, before and after](evidence/narrow-review.png)

```sh
export CAPTURE_SAMPLE_DATA=1 CAPTURE_THEME="Twilight Two"
export CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,1440,900]"}'
steps='wait:12000;shot:sections;click:97,255;wait:12000;shot:evidence'
steps+=';click:97,223;wait:3000;click:400,392;wait:2500;click:296,56;wait:1500'
steps+=';click:400,343;wait:2500;move:900,700;wait:500;shot:document'
steps+=';click:22,885;wait:1500;click:95,90;wait:1200;shot:view-menu'
steps+=';key:escape;wait:500;click:22,885;wait:1200'
steps+=';resize:390,800;wait:2000;shot:narrow;resize:1440,900;wait:2000'
steps+=';click:97,223;wait:1500;click:400,269;wait:3000'
steps+=';move:900,700;wait:500;shot:issue-documents'
make capture OUT=dist/capture STEPS="$steps"
```
