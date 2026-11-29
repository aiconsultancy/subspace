# Font role family lists

## Intent

A theme should be able to ask for a family that some machines lack and name
the family to use on those machines, as CSS `font-family` does. Today a font
role names one family. When that family is missing, the role takes the
automatic fallback and shows a notice, even when the machine or the app has
a suitable second choice, such as a family the app embeds.

Themes that name one family must behave as before.

## Spec

- `subspace_dashboard::typography::resolve_role` accepts one family or a
  comma-separated list. A request that exactly names an installed family is
  used whole first, because an installed family can contain a comma and
  Settings saves that exact name. Otherwise it splits the request on commas,
  trims spaces around each family and ignores empty entries.
- The role takes the first family in the list that is installed, compared
  without case, as for a single family. A family the app embeds counts as
  installed, as [Embedded fonts](../bundled-fonts/README.md) describes.
- A request with no families, such as an empty string or `" , "`, means the
  role is unset. It takes the fallback without a warning.
- When no family in the list is installed, the role takes the fallback and
  adds one warning that names the role and the list, for example
  `Body text: none of Missing Sans, Missing Display is installed; using Arial`.
  A request that names one family keeps the existing warning,
  `Body text: Missing Sans is not installed; using Arial`.
- The rule applies to every role that `resolve_role` resolves: the theme's
  `font.family` and `mono_font.family`, the `subspace.fonts` heading, body and
  mono entries, and `subspace.groupHeading.font`. Settings and the theme
  designer still offer one family per role.
- The theme metadata keeps its existing 128-character limit for each role
  request. A list shares that limit with its commas and spaces; a longer
  request is rejected when the theme is read. This change does not raise or
  reshape the bound.
- The public API does not change.

## Delivery

One table of `resolve_role` cases in `board-kit/dashboard/src/typography.rs`
checks the family and the warnings for each request:

- A single family resolves as before: an installed family matches without
  case, and a missing family warns once with the existing message.
- A list takes its first installed family without a warning, whichever
  position that family has.
- A list with no installed family warns once and names the list. A blank list
  is unset and does not warn.
- Spaces around families and empty entries are ignored. A list that reduces to
  one family uses the single-family message.
- An installed family whose name contains a comma matches whole before the
  request is split, and a request that is not that exact family is still read
  as a list.

Test in `host/app/src/theme/fonts.rs`: a heading and body list whose first
family is missing resolves to the embedded family that follows it, without a
warning, and leaves the automatic code font unchanged.

Test in `host/app/src/jig/tests/designer.rs`: switching to a base theme whose
group heading names a list keeps the list through preview and Save, though the
one-family picker cannot show it.

Test in `host/app/src/theme/preview_tests/font_overrides.rs`: an active theme's
group-heading list does not become a shared font choice, so it cannot be
chosen for headings, body text or code.

The [appearance guide](../../appearance.md) describes family lists.

Nothing changes on screen by default: no bundled theme names a list.

## Tasks

- [x] Split, trim and resolve family lists in `resolve_role`.
- [x] Warning that names the list when no family is installed.
- [x] Tests for lists, single families, blank lists, spaces and empty entries.
- [x] Appearance guide.
- [x] `make check` and `mise run quality` in the Framework, and `make check`
      in the desktop.
