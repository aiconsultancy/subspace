# Inbox pagination and empty results

Use **Show more** to append another page. The button keeps keyboard focus
while the page loads. On the final page the button disappears and focus
moves to the first new title. If you have moved to another control, focus
stays there.

A screen reader announces the current view, active filters and number of
notifications shown. The count covers the pages loaded so far. The unread
badge in the main menu still covers the whole Inbox.

When filters hide all results, choose **Clear filters** to see other
notifications in this view. If the unfiltered **Unread** view has no
results, choose **All** to see notifications you have already read.

## Check keyboard focus in the mock app

1. In `src/integrations/notifications/api.ts`, temporarily change the
   notification list request from `limit: "25"` to `limit: "3"` to split
   the six unread sample notifications into two pages.
2. Open `/inbox?as=contributor&latency=1000` in the mock app. Tab to
   **Show more** and press Enter. Focus should move to the fourth
   notification, **Progress on PLAT-31**.
3. Reload and repeat. Press Shift+Tab while the page loads and check
   that focus stays on the control you moved to. Restore the original limit.

The Inbox page tests also cover both paths without changing the limit.
Run `pnpm exec vitest run src/pages/inbox/InboxPage.test.tsx` from
`subspace-web`.

## Filtered empty state

These cards show the message when the current filters exclude all
notifications. Open `/inbox?as=contributor&from=agents&types=mentioned&latency=0`
in the mock app to reproduce them.

![Dark theme before and after the filtered Inbox message](evidence/card-dark.png)

![Light theme before and after the filtered Inbox message](evidence/card-light.png)
