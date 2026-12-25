# Document catalogue navigation

Use **Next page** to move through a long list. **Previous page** retraces
those steps, even after you open a document, change revision and choose
**Back to Documents**. **First page** goes straight to the start.

The browser remembers up to 100 page transitions across searches. Each
transition belongs to one project, document type and search. Reloading
the browser or resetting access clears this history. A shared link can
restore a page without a known previous page.

Shared links can select issue documents with `scope=issue`. The reader
also accepts `/documents/project/<key>/<id>`. Reader links with
`from=documents` carry the catalogue project, search and page in
`project`, `q` and `cursor`. Opening another revision keeps that return
location.

## Check in the mock app

1. Open `/documents?project=PLAT&as=contributor&latency=0`. For these
   captures the browser requests `limit=1` on the mock project documents
   list so each of the three results has its own page.
2. Choose **Next page** twice. Open **Old onboarding notes**, then choose
   **Back to Documents**.
3. Choose **Previous page** twice. Check that **Release checklist** appears
   first, then **Platform API architecture**. The first page has no
   **Previous page** button.

![Dark theme before and after adding Previous page](evidence/card-dark.png)

![Light theme before and after adding Previous page](evidence/card-light.png)
