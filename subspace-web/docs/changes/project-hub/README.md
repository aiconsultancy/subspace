# One place for a project

A project's pages now share one row of tabs under the top bar: **Overview**,
**Issues**, **Decisions**, **Documents**, **Evidence** and **Settings**.

- **The tabs are links.** They open the pages that were already there with
  the project chosen, so each address can be shared. The row shows on
  Issues, Decisions, Documents and Project evidence while the page shows one
  project. Choose another project and the tabs follow it. Choose
  **All projects** and they go.
- **What each person sees.** Everyone who can read a project can open its
  settings, so everyone has that tab. **Evidence** shows where the API offers
  it. An archived project has **Overview**, **Decisions** and **Settings**,
  because the other pages cannot open one.
- **Where the tabs come from.** Each page gives the row the project it already
  shows, so the overview and settings have their tabs even when the list of
  projects does not load, and lose three of them as soon as someone archives
  the project. While the project itself loads, or if it does not load, those
  two pages use the list instead. A project that is gone has no tabs.
- **Open decisions.** The overview lists the project's five newest open
  decisions, with a link to all of them. The list follows live changes and
  keeps the last one read if a refresh fails. With none open, the panel is
  left out. If the first read fails, the panel stays to offer a retry and says
  when that finds none. A decision's row goes by the width of its list, so the
  title has most of the row here too, beside the project's properties.
- **One project's decisions.** An empty **Decisions** tab names the project,
  and clearing the filters keeps it. An address with a project the person
  cannot open says that the project was not found and offers **Show all
  projects**. While the list of projects does not load, the project select
  shows the project by its key, beside **All projects**. A page with no
  decisions has the button too.
- **Repositories** are only in **Settings**. The overview had a second copy of
  the same controls. People who cannot change them see a read-only list
  there. In **Admin**, the projects listed beside a linked repository open
  there.
- **Header buttons.** The tabs replace the buttons in the top bar on the
  overview and in settings. **Initiative access** and **Project access** are
  now beside **Your access** in settings.

- **Panels.** The overview's panels use the same component as the other pages.
  Its headings had shrunk to 14 px and are 16 px again wherever it is used.

On a phone the row wraps, so no tab is out of sight.
`e2e/project-hub.test.ts` checks the tabs by keyboard in both themes, at
320 px wide and on a phone turned sideways.

The captures are from mock mode in Chromium at 1280 px and 393 px wide. The
cards compare the project overview
([dark](evidence/card-overview-dark.png),
[light](evidence/card-overview-light.png)), project settings
([dark](evidence/card-settings-dark.png),
[light](evidence/card-settings-light.png)), the overview on a phone
([dark](evidence/card-phone-dark.png),
[light](evidence/card-phone-light.png)) and Fleet activity, where **Admin** has
its two rows ([dark](evidence/card-admin-dark.png),
[light](evidence/card-admin-light.png)).
