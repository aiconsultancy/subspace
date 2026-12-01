# Glass material controls

## Intent

Keep dense desktop chrome quiet and make the active Space easy to find in
both light and dark themes. Let theme authors tune the existing glass
material without editing JSON.

## Spec

- **Theme Designer › Controls › Glass material** previews glass fill
  strength, selected shadow strength and shadow softness in the live app.
  Save writes the theme, Cancel restores the prior appearance, and the
  section reset restores the selected base theme's values.
- The outline of a selected glass capsule stays visible without a fill or
  lifting shadow. Tuning the material does not change tab measurements,
  keyboard focus or hover and pressed feedback.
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

## Tasks

- [x] Add the shared material controls and theme persistence.
- [x] Keep hover, focus and selection legible independently of the shadow.
- [x] Show the shared component in the Designer and Component gallery.
- [x] Compare and review the isolated fixture captures.
