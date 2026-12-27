# One Admin entry with four tabs

The main menu listed up to four administration pages. It now has one link,
**Admin**, and the pages share a row of links at the top.

| Tab              | What it opens                                                               |
| ---------------- | --------------------------------------------------------------------------- |
| **People**       | Everyone who has signed in, and what they can reach                         |
| **Initiatives**  | Initiatives and access                                                      |
| **Fleets**       | Fleet access and, beside it, Fleet activity. The chosen fleet carries over. |
| **Organisation** | Document types, which were behind a button on **Projects**                  |

- **Who sees what.** Administrators see all four. Someone who is not an
  administrator sees only **Fleets**, wherever they could open Fleet access
  before. No guard has changed, and the API still decides access.
- **Addresses.** Every address still works. `/admin/document-types` is now
  the Organisation page. `/projects#document-types`, where it used to lead,
  sends administrators there.
- **Projects.** People who cannot open Admin keep the read-only list under
  **Document types**. On a phone up to 400 px wide, the **Archived projects**
  button reads "Archived", so the title fits beside it.
- **People.** The header keeps **Export**. The tabs replace its link to
  Fleet access.
- **Width.** Fleet activity takes the width of the other administration
  pages, so the tabs stay in place from page to page.

With two initiatives, an administrator's main menu needs 506 px of height.
It needed 706 px before this change and the
[account menu](../account-menu/README.md) one.

The captures are from mock mode in Chromium.
