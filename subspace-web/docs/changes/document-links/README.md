# Any document opens by its ID

`/documents/<ID>` opened only an issue's document. For a project's or an
initiative's it said that the document was not found, even to people who could
read it. A result or link that holds nothing but an ID had nowhere to go.

The address now finds where the document is read:

- **An issue's document** opens as before. The page and the tab name it by its
  key, whichever address opened it.
- **A project's document** opens in its home project, at the revision that the
  address asks for. The address by ID leaves no step of its own in the history.
- **An initiative's document** opens in a project that links to it, preferably
  one that is not archived.
- **A document in no project that the person can open** is read there, without
  editing. The page shows only the latest revision, and says so when the
  address asks for another. It also says when the document is archived or
  empty.

A document that the person may not read is still reported as not found, whether
or not it exists. One that is gone when the page refreshes closes, and its
title leaves the tab, on a project's own page too. If the document or the project list does not load, the
page offers to try again.

Finding the place reads the document, so the page it opens on starts with that
copy instead of asking for it again. A project's page that already has a newer
copy keeps its own. A document read more than half a minute ago is read again
before it opens, as it may have moved to another project.

The captures are from mock mode in Chromium: a project's document by its ID
([dark](evidence/card-project-dark.png),
[light](evidence/card-project-light.png)), and a document that only an
initiative holds, asked for at revision 7
([dark](evidence/card-alone-dark.png), [light](evidence/card-alone-light.png)).
Two more show an issue's document by its ID
([dark](evidence/card-issue-dark.png), [light](evidence/card-issue-light.png)),
and a revision that is not there, which wraps on a phone 320 px wide
([dark](evidence/card-phone-dark.png), [light](evidence/card-phone-light.png)).
The [sample data](../../sample-data.md) has one of each.
