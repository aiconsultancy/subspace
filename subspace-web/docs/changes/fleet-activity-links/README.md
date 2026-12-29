# Open a shared Fleet activity link

Open a link with `?subject=example%2Fproject` to see activity for
`example/project`. If both parameters appear, `repository` takes precedence.
Changing the filters writes `repository` to the URL. **Clear filters** removes
the repository filter and keeps the selected fleet.

Events show the actor ID if no name is available. Press Enter on **Load older
activity** to move focus to the first older event.

The [dark](evidence/card-dark.png) and [light](evidence/card-light.png)
cards show the same mock link before and after the repository filter is restored.
