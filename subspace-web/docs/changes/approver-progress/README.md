# Who has approved a decision that needs everyone

A decision can wait for several named people. The page listed their names but
not who had answered, so a reader had to open the history to see whose
approval was missing.

- **When everyone must approve,** each name under **All must approve** now says
  "Approved" or "Not answered yet".
- **When any one approval is enough,** nobody is marked as waiting. After the
  decision, the person who approved it is marked.

`PropertyList.test.tsx` checks each case. The captures show D-00023-WEB from
the [sample data](../../sample-data.md) in mock mode in Chromium, in the
[dark](evidence/card-dark.png) and [light](evidence/card-light.png) themes.
