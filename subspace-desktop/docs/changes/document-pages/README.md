# Nested pages, templates and favourites in Projects

## Intent

A project's documents are a tree of pages that people arrange themselves, a new
document can start from a template, and a person keeps the documents they come
back to at the top of the navigator (SUB-229). A service without one of the
three shows no trace of it.

It builds on [reading and editing documents](../document-editing/README.md) and
the [pages client](../document-pages-client/README.md).

## Spec

### Pages

- **Documents is a tree** of up to five levels, in the order people chose. Each
  branch is read when it is opened. The open branches stay open in every
  project while the app runs, until the account or its access changes.
- **The list keys** (**Down**, **Up**, **Home** and **End**, or **J** and **K**)
  go from page to page, and **Enter** opens one. The chevron is a stop for
  **Tab** before its page.
- **A row's menu**, from its button or a right-click: **New child page**, **Move
  up**, **Move down**, **Move…** and **Archive…**. An archived row has
  **Unarchive**.
- **Other documents** lists apart what is linked to the project and has no place
  in its tree: archived documents, and those whose home is elsewhere. A search
  shows a flat list, as before.
- **Move…** offers every page of the project and the top level. It says why a
  place does not do before **Move page** can be chosen: the page itself, a page
  below it, the place it already has, or a sixth level. The pages below it move
  with it.
- **Archiving a page with pages below it** asks whether they move up a level or
  are archived too. The choice covers the pages there when the service
  applies the change, including any added since the confirmation opened.
- **An open document** has the pages above it over its title and **Child pages**
  under its text, each a way to its page. A person who may add one has **New
  child page** there too.

### Templates

- **New document** and **New child page** offer **Start from**: **Blank
  document**, the project's templates, then the organisation's.
- A template takes the place of the type and the text. A line says which type
  the copy gets, and that later changes to the template leave it alone. The copy
  of a template with a retired type gets none, and the line says so.
- When the service refuses the copy, the templates are read again. If the chosen
  one is gone, the form says so and waits for another choice. The title stays.
- Templates are managed in the web app.

### Favourites

- **A star** on each row of Documents and in an open document's toolbar.
- **Favourites** comes first in the navigator in every project, in the person's
  own order, and is not there while it is empty. A favourite opens in its own
  project. An archived one stays and says **Archived**.
- In the side navigator, drag one to another place. Both layouts offer
  **Move up** and **Move down** in the menu.
- A change shows at once. Changes are sent one after another. One that is
  refused goes back, with the reason in a toast. When the reply is lost, the
  toast says that it could not be confirmed, and the list is read again.

### Reading again

The service sends no word of changes to pages, archiving or favourites. The
Space reads what a write touched again, and all three once a minute while its
window is in front. Such a read keeps what is on show when the service does not
answer.

### Access

**Move up**, **Move down** and **Move…** show to a person who can edit the
project's work. **New child page**, **Archive…** and **Unarchive** show to one
who can manage it. The reader also honours the owner and administrator
permissions on a page that belongs to an initiative. A child stays in that
initiative, even when opened from a different project.

## Shared parts

The navigator keeps its project sections. Favourites use the same row menu
and the list uses the existing list keys. **Start from** uses an anchored
menu so a long catalogue does not push the title off the form. The type and
text of a blank document stay in that form when a template is selected.

## Board checklist: projects

Identity and registration

- [x] ID, descriptor, icon and registration are unchanged.
- [x] The Space has no process to keep when disabled.

Layout and UI

- [x] The toolbar still ends in actions. The tab strip and the dock headers
      keep their shared edge. The inspector retains the selection's details.
- [x] The navigator follows the drawing. The reader keeps the shell's reading
      width. The list and the form wrap when the docks close.
- [x] Shared controls handle buttons, fields, menus, dialogs and feedback.
      Projects has several kinds of page so it does not use a list dashboard.
- [x] Status and palette commands stay the same. The list keys are above.
      Escape dismisses the menu or dialog.
- [x] Loading and failures stay with their section. The user can reload the
      list. A lost reply to creation prevents a second submission until the
      person cancels and can check the list.
- [x] Quit warnings for the editor stay the same. A new document is kept in
      the form only while the Space is open.

Settings, data and search

- [x] No setting is added. Open branches are kept in the window. Favourites
      belong to the signed-in person on the service.
- [x] Reads and writes run in the background. A change of account or access
      invalidates their replies. Search hits still open projects and milestones.

Agent tools, chat, notifications and other Spaces

- [x] No new tool, chat context, notification or Space contract is needed.

Help, diagnostics and tests

- [x] The Projects guide describes branches, copies and favourites.
- [x] Tests exercise both services and missing capabilities, changes of scope,
      refusals, lost replies and reads that overlap writes.

## Captures

Taken on macOS with the shared [sample data](../../capture.md#sample-data).
The before images come from the main branch before this change. Both sides
use Twilight Two at 1440 by 900. The light examples use Cupertino Light.
The narrow window is 390 by 800.

[Before](evidence/tree-before.png) · [After](evidence/tree.png)

![Pages and favourites](evidence/tree-review.png)

[Before](evidence/reader-before.png) · [After](evidence/reader.png)

![Child pages in the reader](evidence/reader-review.png)

[Organise a branch](evidence/menu.png)

![Organise a branch](evidence/menu-review.png)

[Start from a template](evidence/templates.png)

![Start from a template](evidence/templates-review.png)

[Move a page](evidence/move.png)

![Move a page](evidence/move-review.png)

[Archive a page with children](evidence/archive.png)

![Archive a page with children](evidence/archive-review.png)

[A page in Cupertino Light](evidence/child.png)

![A page in Cupertino Light](evidence/child-review.png)

[The tree at 390 points](evidence/narrow.png)

![The tree at 390 points](evidence/narrow-review.png)

### Reproduce

From the Desktop folder, run the following commands.

```sh
export CAPTURE_SAMPLE_DATA=1
export CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,1440,900]"}'
# Before, on the main branch used for comparison
make capture CAPTURE_THEME="Twilight Two" OUT=dist/document-pages/before STEPS='wait:8500;click:100,223;wait:2400;move:960,765;wait:400;shot:list;click:421,430;wait:2500;shot:reader'
# Before, on the main branch used for comparison
make capture CAPTURE_THEME="Twilight Two" OUT=dist/document-pages/before-reader STEPS='wait:8500;click:100,223;wait:2400;move:960,765;wait:400;click:420,343;wait:2500;shot:reader'
make capture CAPTURE_THEME="Twilight Two" OUT=dist/document-pages/pages STEPS='wait:8500;click:100,352;wait:2400;move:960,765;wait:400;click:326,433;wait:2400;move:960,765;wait:400;shot:expanded;click:1030,433;wait:700;shot:menu;key:escape;click:410,433;wait:2500;shot:reader;resize:390,800;wait:1600;shot:narrow'
make capture CAPTURE_THEME="Twilight Two" OUT=dist/document-pages/options STEPS='wait:8500;click:100,352;wait:2400;move:960,765;wait:400;click:326,433;wait:2400;move:960,765;wait:400;click:1030,433;wait:750;click:1095,464;wait:2400;move:1050,770;wait:500;click:635,393;wait:1000;shot:templates;key:escape;wait:600;click:478,671;wait:2450;click:1030,433;wait:750;click:1095,566;wait:2200;shot:move'
make capture CAPTURE_THEME="Cupertino Light" OUT=dist/document-pages/light STEPS='wait:8500;click:100,352;wait:2400;move:960,765;wait:400;click:326,413;wait:2000;shot:tree;click:410,451;wait:2300;shot:child;resize:390,800;wait:1500;shot:narrow'
make capture CAPTURE_THEME="Cupertino Light" OUT=dist/document-pages/narrow STEPS='wait:8500;click:100,352;wait:2400;move:960,765;wait:400;resize:390,800;wait:1700;shot:narrow'
make capture CAPTURE_THEME="Twilight Two" OUT=dist/document-pages/confirm STEPS='wait:8500;click:100,352;wait:2400;move:960,765;wait:400;click:326,433;wait:2400;move:960,765;wait:400;click:1030,433;wait:950;click:1095,592;wait:2200;move:960,765;wait:500;shot:archive'
```
