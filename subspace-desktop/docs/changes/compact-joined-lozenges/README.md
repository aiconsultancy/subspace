# Compact joined lozenges

## Intent

Fit radio choices into tighter desktop layouts without changing standalone
lozenges.

## Spec

Joined lozenges share a single divider at each join and round only the
group's outer corners. The selected segment owns both adjacent dividers
so its accent outline stays complete. Theme Designer sets height, horizontal
padding, corner radius and glass tint. The radius cannot exceed half the height.
Callers can set a fixed height and padding and still use the theme's radius
and tint. Settings › Layout uses the theme-sized group for Navigator position.

The Component Gallery shows 22 px, 28 px, 34 px and theme-defined groups on
one card. Each starts on Mine and lets people compare the selected centre
and end segments using a pointer or the keyboard without affecting the
other examples.

## Delivery

| Fixture | Before | After |
| --- | --- | --- |
| Twilight Two, gallery card | [Separate lozenges on main](evidence/gallery-twilight-before.png) | [Joined sizes](evidence/gallery-twilight-after.png) |
| Twilight Two, Navigator position | [Separate options on main](evidence/settings-twilight-before.png) | [Side](evidence/settings-twilight-side.png), [Top](evidence/settings-twilight-top.png) |
| Twilight Two, Theme Designer | [Controls on main](evidence/designer-twilight-before.png) | [Four joined lozenge sliders](evidence/designer-twilight-after.png) |
| Cupertino Light, Compact sample | [Mine](evidence/gallery-light-mine.png) | [Closed](evidence/gallery-light-closed.png) |
| Cupertino Dark, Compact sample | [Mine](evidence/gallery-dark-mine.png) | [Closed](evidence/gallery-dark-closed.png) |

The click comparisons change only the Compact sample. The gallery tests
also check mouse and keyboard selection for each of the four groups.
Moving selection between segments leaves their bounds unchanged. The
Settings fixture compares the two choices before saving either one.

## Tasks

- [x] Reuse the radio group for joined geometry and theme controls.
- [x] Use the theme-sized group in Settings and show all four sizes in the gallery.
- [x] Verify that each gallery sample changes independently.
- [x] Verify the selected outline in the middle and at both ends.
