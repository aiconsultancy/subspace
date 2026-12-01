# Product mark colours and size

## Intent

An app whose mark has several colours should be able to show it as it is in
the toolbar, at a size that suits it, instead of the tinted one-tone mark.

## Spec

- `ProductBuild::logo` is a `ProductLogo` with a `style` and a `size`.
- `ProductLogo::DEFAULT` keeps the tinted themed mark at 14 px.
- `LogoStyle::Image` keeps the mark's own colours.
- The toolbar slot is square; the artwork keeps its proportions inside it,
  and a narrow window caps the slot before the switcher or overflow controls
  lose their room.
- A short window caps the slot at a quarter of its height, so a large mark
  cannot crowd out the workspace.
- The toolbar slot, the activity mark and the indent of the row below the
  tabs follow the size.

This is a breaking change to `ProductBuild`: a struct literal must add
`logo`, and `logo: ProductLogo::DEFAULT` keeps the old behaviour.

## Delivery

Shell tests cover the default, the installed size, the cache paths of a
themed mark, the contained proportions of a tall mark and the narrow window
that caps the slot. The Subspace App sets `ProductLogo::DEFAULT`, so it does
not change. The appearance guide describes the product mark.

## Tasks

- [x] `ProductLogo`, `LogoStyle` and the toolbar slot.
- [x] The Subspace App and the README example set the default.
- [x] Appearance guide and UI components catalogue.
