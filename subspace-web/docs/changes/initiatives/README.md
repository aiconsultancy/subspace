# Find and create initiatives

**Manage initiatives** opens the readable hierarchy at `/initiatives`. Each
row opens the existing overview, including its projects, sub-initiatives
and daily updates. People with no direct memberships can still reach the directory.

Human administrators can use **New initiative** in the sidebar or the
directory to choose a name, an owner and an optional parent. The form
defaults to the current administrator. Creation uses the existing API.
The directory and membership queries refresh before the new overview opens.

**Initiative settings** contains fleet assignments and the repository
catalogue alongside the existing controls. The permission checks and the
repository usage check still apply. **Admin → Access** handles grants and
roles. Existing project and access links retain their destinations.

## Verification

The directory tests cover creating a child, returning to the list,
accessibility and a viewer opening the creation link. The existing settings
and repository tests now exercise the controls on the overview.

The fixture captures show [the directory in dark](evidence/review-dark.png)
and [light](evidence/review-light.png) themes, and the creation form in
[dark](evidence/new-dark.png) and [light](evidence/new-light.png) themes.
