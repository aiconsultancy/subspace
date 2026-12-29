# Decision comment links

## Intent

A Space can refer to the specific comment that prompted a notification.
The receiving Space controls access, paging and presentation.

## Contract

`decisions::comment_link` adds a single `#comment=<id>` fragment to a
validated decision link. The ID contains 1 to 128 ASCII letters, digits,
hyphens or underscores. `from_comment_link` validates both fields and
returns borrowed references. It rejects extra fragments, paths, query
strings and encoded input. The existing `link` and `from_link` functions
still accept plain decision references only.

## Delivery and checks

This additive helper keeps the version 1 `OpenDecision` request and broker
declarations unchanged. Senders can fall back to a plain link when the
comment ID is absent. Receivers should leave the decision readable when
the comment cannot be found and preserve the navigation origin for Back.
The contract tests cover round trips, malformed inputs and compatibility
with plain links. No component, new dependency or registration is needed.
