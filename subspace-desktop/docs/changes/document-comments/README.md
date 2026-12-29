# Conversations on documents

## Intent

People can discuss a passage while reading the document, then get back to
the conversation from their Inbox. A service that does not advertise
`documentComments` keeps the existing inspector.

## Spec

- **Comments** shows the count and the threads. **Details** keeps the document
  information and offers **Follow** or **Unfollow**. With the inspector closed,
  read the discussion below the text.
- On the latest published revision, select a passage and choose **Comment**.
  The quote, its surrounding text and the revision identify the passage.
  When the selection cannot be traced to an exact range of Markdown, the
  composer explains why and offers a comment on the whole document.
- Select a mark to find its thread. Select a current quote to find the passage.
  A passage that can no longer be located keeps its words and revision. Resolved
  threads, older revisions and drafts have no marks.
- Reply, resolve and reopen threads. Use Markdown or mention a person with
  **@**. Authors can edit their own comments. A deletion asks first and
  checks the version the person saw.
- The signed-in person's windows share the discussion and unsent text. A
  refresh, a failed post and closing a document tab leave that text available
  in this session. A lost reply leaves the result unconfirmed.
- Viewers can read and follow. Archiving the document or its home makes
  the discussion read-only. The service decides whether to accept a write.
- Follow for new comments and published revisions. Mentions still reach
  people who have unfollowed. The Inbox in Issues opens Projects at the
  comment or document, and supports a reply to a comment.

## Shared parts

The Framework supplies the Markdown selection and passage marks, the comment
row and thread, the composer with mentions and the deletion question. Projects
owns document permissions, draft state, passage placement and the live read.
Issues keeps its existing timeline and opens a document using the typed
`OpenDocument` request. Decisions uses the same deletion question.

## Board checklist: projects

- [x] The Space keeps its identity, registration, navigator and toolbar. No
      new setting, process or search provider is needed.
- [x] The inspector and inline view use the same comments pane. Shared
      controls handle tabs, the composer, actions and confirmations.
- [x] The composer keeps keyboard submission, preview and Escape. Unsent and
      unconfirmed comments contribute to quit warnings.
- [x] Reads and writes run in the background. Live changes request another
      read. A manual refresh also works while disconnected. Changing account
      or access drops the old discussion.
- [x] Projects handles the document request in the Space contract. The
      [Projects guide](../../../spaces/projects/help.md) explains comments.
- [x] Tests cover selection, permissions, two windows, failed writes,
      refreshes, changing accounts and links to a reply.

## Board checklist: issues

- [x] Existing Inbox rows, controls, keyboard actions, filters and settings
      stay in place. The capability check runs with the background read.
- [x] Comment, mention and revision notices open Projects. The contract is
      listed in the Space audit. A failed navigation leaves feedback.
- [x] The [Issues guide](../../../spaces/issues/help.md) describes the
      document notices. The Inbox tests exercise destination and reply handling.

## Board checklist: decisions

- [x] Only the deletion prompt moves into the Framework. Decisions keeps
      its existing permissions, keyboard behaviour and data flow.
- [x] Registration, layout, settings, search and help are unchanged.

## Captures

Taken on macOS with the shared [sample data](../../capture.md#sample-data).
The wide
window is 1440 by 900, the narrow one 390 by 800. The themes are Twilight Two
and Cupertino Light.

[Discussion beside the text](evidence/threads.png)

![Discussion beside the text](evidence/threads-review.png)

[Reply to a thread](evidence/reply.png)

![Reply to a thread](evidence/reply-review.png)

[Comment on selected text](evidence/passage.png)

![Comment on selected text](evidence/passage-review.png)

[Following the document](evidence/details.png)

![Following the document](evidence/details-review.png)

[Threads in a narrow window](evidence/narrow.png)

![Threads in a narrow window](evidence/narrow-review.png)

[Add a comment](evidence/composer-narrow.png)

![Add a comment](evidence/composer-narrow-review.png)

### Reproduce

From the Desktop folder, run the following commands.

```sh
export CAPTURE_SAMPLE_DATA=1
export CAPTURE_STATE='{"app.dashboard":"projects","app.window":"[40,40,1440,900]"}'
make capture CAPTURE_THEME="Twilight Two" OUT=dist/document-comments/passage STEPS='wait:8500;click:100,352;wait:2400;move:960,765;wait:400;click:410,342;wait:2400;move:960,765;wait:450;shot:comments;click:1170,438;wait:900;shot:reply;key:escape;wait:650;drag:316,288,635,288;wait:1200;shot:selection;click:1248,54;wait:750;shot:details;resize:390,800;wait:1600;scroll:160,560,-1200;wait:1150;shot:narrow;scroll:160,560,-4000;wait:1100;shot:composer'
make capture CAPTURE_THEME="Cupertino Light" OUT=dist/document-comments/lastlight STEPS='wait:8500;click:100,352;wait:2400;move:960,765;wait:400;click:410,332;wait:2400;move:960,765;wait:450;shot:comments;drag:320,282,639,282;wait:1200;shot:selection;resize:390,800;wait:1500;scroll:160,560,-1300;wait:1200;shot:narrow;scroll:160,560,-4000;wait:950;shot:composer'
```
