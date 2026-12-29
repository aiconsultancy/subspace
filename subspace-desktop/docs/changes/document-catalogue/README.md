# Search project and issue documents

Find a document without knowing which issue holds it. Projects keeps one query when switching between linked documents and issue documents. Each source has separate results and pagination.

## Using the catalogue

In Projects, select Documents and search by title. Use Show issue documents to search by title, type or reference. Select a title to open its displayed revision in Issues. Select the issue key to inspect approvals or upload evidence with the permissions on that issue. Project documents use the latest linked revision. If it has changed since listing, reload before opening it.

## Delivery and checks

Deploy the API before Desktop. No database migration is needed. The issue catalogue lists readable metadata only. Both stores check the project scope and bind cursors to the search. Check blank and mixed-case searches, scope changes, refused access and loading another page. The older provider keeps its project view.

The local Projects fixture shows [linked documents](evidence/docs.png), [issue results](evidence/issues.png) and the [pinned reader](evidence/reader.png). Compare the [original tab](evidence/before.png).

![Issue documents](evidence/catalogue.png)
