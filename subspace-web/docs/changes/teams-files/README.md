# Project files in Teams

The group chat tab shows the linked project and your own uploads. Choose a
file, check the project name and select **Upload to project**. Project
members can read the attachment in Subspace. **Copy** puts the attachment
reference on your clipboard for use in chat.

The tab uses the Teams theme. The two examples show the confirmation step
with local fixture files.

- [Light theme](evidence/light-review.png) · [Capture](evidence/light.png)
- [Dark theme](evidence/dark-review.png) · [Capture](evidence/dark.png)

The production build includes `teams-files.html` in a separate Vite pass.
To exercise the offline host and file API fixtures, run
`mise exec -- pnpm exec playwright test e2e/teams-files.test.ts`.
