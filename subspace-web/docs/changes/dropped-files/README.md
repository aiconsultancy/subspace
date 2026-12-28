# Files dropped beside their place

A file dropped where no part of the app takes it was left to the browser. In
Chromium it opened in a new tab. Other browsers may open it in place of the
app, and unsaved text is lost. The app now refuses such a file: nothing happens,
and the pointer shows that it can't be dropped there. Only over the formatted
document editor does the pointer not say so.

| Dropped on an issue                   | Before                    | Now     |
| ------------------------------------- | ------------------------- | ------- |
| Beside the place that takes files     | Opened in a new tab       | Refused |
| With a confirmation or **Edit** open  | Opened in a new tab       | Refused |
| On the file viewer                    | Added to the issue unseen | Refused |
| On a Word document in the viewer      | Opened in a new tab       | Refused |
| On **Add files**, or a form for files | Added                     | Added   |

- `stray-files.ts` refuses what nothing has taken. The app starts it on every
  page, sign-in included, just after the first paint. The Teams files page is an
  app of its own, without it.
- Word and PDF files show in a frame, which keeps a drop to itself. Files go past
  a frame once they have been dragged over the app (`use-stray-files.ts`). A Word
  document also refuses one that reaches it first. A file that enters the window
  straight onto a PDF is still left to the browser.
- In one rare case a frame ignores the mouse until the next drag of a file, or
  until the viewer is opened again: what was under the pointer goes away, and the
  drag leaves the window before it moves again.
- `use-file-drop.ts` takes files for one element. While a dialog is open, only
  an element inside it takes them. A new place for files uses this hook.
- Other drags, such as text into a field or a card on a board, are unchanged. So
  is a picture dragged from a page into a comment, which gets its address.

Nothing looks different until a file is dragged, so there are no captures.
`e2e/dropped-files.test.ts` drops real files on each of these places in
Chromium.
