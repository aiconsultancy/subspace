# Files dropped beside their place

A file dropped where no part of the app takes it was left to the browser. In
Chromium it opened in a new tab. Other browsers may open it in place of the
app, and unsaved text is lost. The app now refuses such a file: the pointer
shows that it can't be dropped there, and nothing happens.

| Dropped on an issue                   | Before                    | Now     |
| ------------------------------------- | ------------------------- | ------- |
| Beside the place that takes files     | Opened in a new tab       | Refused |
| With a confirmation or **Edit** open  | Opened in a new tab       | Refused |
| On the file viewer                    | Added to the issue unseen | Refused |
| On **Add files**, or a form for files | Added                     | Added   |

- `use-stray-files.ts` refuses files on every page of the app, sign-in
  included. The Teams files page is an app of its own, without it.
- `use-file-drop.ts` takes files for one element. While a dialog is open, only
  an element inside it takes them. A new place for files uses this hook.
- Other drags, such as text into a field or a card on a board, are unchanged.

Nothing looks different until a file is dragged, so there are no captures.
`e2e/dropped-files.test.ts` drops real files on each of these places in
Chromium.
