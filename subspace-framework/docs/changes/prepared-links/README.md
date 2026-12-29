# Links in prepared Markdown

## Intent

Let a Space follow links in a cached Markdown page while keeping comments
anchored to the original text.

## Spec

`RichText::claim_links` sets the owner's handler without changing the source
map. A handler that returns false leaves the link to the shared policy.

## Delivery

The Rich text gallery card handles a link in its marked text. A window test
clicks a link and checks a passage beyond a removed HTML element.

## Tasks

- [x] Expose the link handler on prepared text.
- [x] Exercise link activation and passage mapping together.
