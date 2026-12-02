# Singular result in Component Gallery

## Intent

The filter footer reads “1 matching components” when the search finds one card.

## Spec

Show “1 matching component.” for one result. Keep the existing wording for
no results, multiple results and results above the display limit.

## Delivery

The footer regression test failed on the singular case before the fix.
All 46 Component Gallery tests passed after the fix.

In Twilight Two, the same `LozengeGroup` search returns one card both
[before](evidence/single-result-before.png) and
[after](evidence/single-result-after.png). Above the build stamp, the only
changed pixels are in the footer's last letter and full stop.

## Tasks

- [x] Correct the singular form and test the result-count boundaries.
- [x] Compare before and after captures using the same search and theme.
