# Glass material controls

## Intent

Keep dense desktop chrome quiet and make the active Space easy to find in
both light and dark themes. Let theme authors tune the existing glass
material without editing JSON.

## Spec

- **Theme Designer › Controls › Glass material** previews glass fill
  strength, selected shadow strength and shadow softness in the live app.
  A selected and an unselected Space sample sit next to the sliders so
  the effect is visible even when the drawer covers the actual title bar.
  Both preview sections expose the samples as labels, not focusable buttons.
  Save writes the theme, Cancel restores the prior appearance, and the
  section reset restores the selected base theme's values.
- The outline of a selected glass capsule stays visible without a fill or
  lifting shadow. Hover has a quiet fill of its own so it does not compete
  with that outline. Tab measurements, keyboard focus and pressed feedback
  stay the same.
- Only the shadow is blurred. The title bar and content keep their solid
  backdrops; behind-window and in-window blur require separate work.

## Delivery

The shared dashboard glass treatment drives the shell, the Designer's
selected Space preview and the Component gallery. The gallery shows rest,
latched and latched without a shadow on the same chrome surface.

The visual comparison uses the isolated Issues fixture in Cupertino Light
and Dark. It compares the base and updated Controls and title bar, and
checks the selected Space with fill and lift turned off. The gallery
capture shows all three toolbar control states; Twilight Two shows the
controls under a theme that starts with Liquid glass off.

The follow-up compares the quieter hover with the earlier zero-fill and
zero-lift captures. Only the hovered Channels tab changes; the selected
Issues tab and neighbouring controls stay in place.

| Theme | Glass preview beside the sliders | Fill and shadow at zero | Title bar with Channels hovered |
| --- | --- | --- | --- |
| Cupertino Light | [Defaults](evidence/controls-light-inline-preview.png) | [Sliders changed](evidence/controls-light-inline-edited.png) | [Zero lift](evidence/toolbar-light-quiet-hover.png) |
| Cupertino Dark | [Defaults](evidence/controls-dark-inline-preview.png) | [Sliders changed](evidence/controls-dark-inline-edited.png) | [Zero lift](evidence/toolbar-dark-quiet-hover.png) |
| Twilight Two | [Liquid glass off](evidence/controls-twilight-inline-preview.png) | | |

The fixture runs changed fill strength from 100% to 0%, softness from 3 px
to 0.5 px with the shadow still on, then shadow strength from 100% to 0%.
The selected sample changed after each drag; the unselected sample and the
preview's position did not.

The Gallery's navigation card compares its theme defaults with no fill or
lift. Hovering Channels in the second sample changes only that tab in
[Cupertino Light](evidence/gallery-navigation-light-hover.png) and
[Cupertino Dark](evidence/gallery-navigation-dark-hover.png). The outlined
PRs tab does not change.

## Tasks

- [x] Add the shared material controls and theme persistence.
- [x] Keep hover, focus and selection legible independently of the shadow.
- [x] Show the shared component in the Designer and Component gallery.
- [x] Compare and review the isolated fixture captures.
- [x] Keep hover quieter than selection and put the live sample next to the sliders.
- [x] Verify the previews expose static labels and the gallery shows the zero-fill state.
