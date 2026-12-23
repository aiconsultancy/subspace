# Issue relations

The detail view shows the first page immediately and fetches the next
page automatically when available. Choose **Load more relations** for
each further page. If a request fails, **Retry loading relations**
retries that page. Loaded links stay grouped by relation kind. The
button disappears when there are no more pages.

The mock captures show a failed continuation on PLAT-31. The three
links already visible stay available during retry.

- [Dark theme](evidence/dark-review.png) · [Before](evidence/dark-before.png) · [After](evidence/dark-after.png)
- [Light theme](evidence/light-review.png) · [Before](evidence/light-before.png) · [After](evidence/light-after.png)

Run `mise exec -- pnpm exec vitest run RelationsPanel.test.tsx` to
exercise overlapping pages, retry, live updates and navigation while a
request is pending.
