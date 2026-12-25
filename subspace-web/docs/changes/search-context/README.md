# Global search context

Run `pnpm dev:mock` and open `/issues/mine?as=admin&latency=0`. Select
**Search** and enter `API`. PLAT-7 is a tracker in progress. PLAT-12 is
an issue in Todo. Each decision shows its status and date. The palette
uses the search response for this information, so opening the list makes
no extra requests for individual results.

Clear the field, select **Inbox** under **Go to** and check that the inbox
opens. The same shortcut works by typing `Inbox` and pressing Enter.

Both comparisons use the same local mock records in Chromium.

![Dark theme comparison](evidence/card-dark.png)

![Light theme comparison](evidence/card-light.png)
