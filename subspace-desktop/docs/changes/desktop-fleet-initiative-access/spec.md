# Specification

- Fleet and Initiative are separate choices in the Channels navigator.
  The toolbar keeps both choices available when the navigator is hidden.
  Fleet choice opens that fleet's group and is remembered for the API,
  account and organisation. Initiative channels keep the IRC destination
  supplied by the API, and switching initiative preserves the fleet choice.
- Projects offers Initiative members and Project members when the signed-in
  human administrator and API support the corresponding roster. The editor
  reads direct roles, sends the reviewed roster version and reloads after
  writes. On a conflict, the user reviews a fresh roster before retrying.
  Project visibility follows direct grants independently of Channels access.
- The Projects background task uses visible projects' linked repositories
  as first-run favourites. Any previously saved list, including an empty
  one, takes precedence.
- A comment attachment worker keeps ownership until a pending removal has
  been reconciled. A failed cleanup stays visible and can be retried.
