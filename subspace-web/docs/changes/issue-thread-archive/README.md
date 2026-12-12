# Issue thread archive

## Intent

People can clear a thread from the default discussion and keep the original
comments available for later reference.

## Specification

- In the Activity panel, a human contributor can archive a thread from its
  first comment. The default discussion and comment count update together.
- Anyone who can read the issue can open **Archived threads**. The history is
  read-only. Replies load when opened, and both roots and replies can be paged.
- **Restore thread** brings the original comments back. The Activity panel
  shows who archived or restored a thread.
- An open reply or edit form prevents archiving its thread. A version
  conflict refreshes the issue and lets the person try again.

## Delivery

The API stores an archive timestamp on the root in both supported databases.
Deploy it before the web interface. The browser only offers the controls when
the signed-in identity advertises `issueThreadArchive`. The archive, discussion
and activity queries use the issue detail's existing live refresh.

## Verification

The store test covers both databases, access, read-only history and restoration.
The web tests cover archive and restore, replies on demand, and accessibility
of the expanded archive. Keyboard checks use the browser mock at desktop and
mobile widths in the supported themes.

## Captures

The captures use the mock issue PLAT-31. The paired review cards frame the same
portion of Activity in each build.

| View           | Before                                         | Archived thread and its reply                  | Review card                     |
| -------------- | ---------------------------------------------- | ---------------------------------------------- | ------------------------------- |
| Desktop, dark  | [Source](evidence/discussion-dark-before.png)  | [Source](evidence/discussion-dark-after.png)   | [Capn](evidence/card-dark.png)  |
| Desktop, light | [Source](evidence/discussion-light-before.png) | [Source](evidence/discussion-light-after.png)  | [Capn](evidence/card-light.png) |
| Mobile, dark   |                                                | [Source](evidence/discussion-mobile-after.png) |                                 |
