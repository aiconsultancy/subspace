# Inspect project access in People

Administrators can select **Filter by project** on **People** when the API
supports project roles. The table shows active people, including those
with inherited access only. Use **Load more people** when the directory
has more pages. The name filter searches the loaded rows.

In scoped mode a direct project role takes precedence. **After removal**
shows the nearest initiative role that would apply, or **No membership**
when there is none. At each level ownership grants Contributor access
before the membership at that level is considered. Organisation-wide
access and administrator access are shown separately from saved roles.
Archived projects only allow direct role removal. For an archived project
outside an initiative, saved roles do not confer scoped access. A missing
initiative record instead produces a warning and hides the role list.

Choose **Change** on a row to open the existing access editor with that
project selected. Choose **Use initiative access** to remove a direct role.
The editor checks the project version, then the table reloads. If someone
changes the roster meanwhile, check the latest role before trying again.
Clear the project filter to give access to someone outside the project.

## Mock walkthrough

Run `mise run dev:mock` and open `/admin/people?as=project-admin&latency=0`.
Select **Platform API (PLAT)** and remove the direct Contributor role
from the person who also has Viewer access through Platform launch.
Close the drawer and check that Viewer now appears as the effective role.

[Dark theme](evidence/card-dark.png) · [Light theme](evidence/card-light.png)
