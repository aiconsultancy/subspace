# Shared project settings links

Open a link such as `/projects/PLAT/settings/documents` to go straight to
**Document approvals**. The browser replaces the path with
`/projects/PLAT/settings#approvals`. Reload keeps that panel in view. Back
returns to the page you visited before opening the link.

| Path ending     | Panel               | Section link    |
| --------------- | ------------------- | --------------- |
| `/general`      | Details             | `#details`      |
| `/documents`    | Document approvals  | `#approvals`    |
| `/workflow`     | Issue workflow      | `#workflow`     |
| `/repositories` | GitHub repositories | `#repositories` |
| `/access`       | Your access         | `#access`       |
| `/archive`      | Archive             | `#archive`      |

The project and your permissions still determine which panels appear.
If a panel is unavailable, the link opens the settings you can see.
Unrecognised section paths show **Page not found**.

## Check the change

These examples show the mock app at 1190 × 756. Open
`/projects/PLAT/settings/documents?as=admin&latency=0` and wait for the
workflow and approval rules to load.

![Shared link to Document approvals in the dark theme](evidence/card-dark.png)

![Shared link to Document approvals in the light theme](evidence/card-light.png)
