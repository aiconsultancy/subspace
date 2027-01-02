# Project reviews

In **Project settings**, **Reviews** lists the reviews a project wants for its
code. Everyone who can read the project can see them. The project lead or an
administrator can change them.

- **Ready-made reviews** come from the
  [AICD skills marketplace](https://github.com/aiconsultancy/skills-marketplace).
  All are off until somebody turns them on.
- **Your own reviews** have a name and say, in your own words, what the
  reviewer should check.
- **Model** is Claude Opus, GPT Sol, both, or a model that OpenCode runs,
  written as `provider/model`. Each model makes a review of its own.

Subspace keeps the list. It does not run the reviews or hold up a merge. To
run them on the last commit of a branch, install the marketplace's
`thermo-nuclear-reviews` plugin, version 1.2.0 or later, and use its
`run-reviews` skill with the key of the issue that asked for the change. It
reads the project's list through the `subspace_reviews.mjs` helper. If you set up
Subspace's helpers before this one existed, set them up again to get it.

The words of your own reviews reach a reviewer on the computer of whoever runs
them, so they are as trusted as the project's lead and administrators.

If somebody else changes the reviews while you edit them, the page shows theirs. Choose **Replace with mine** to save yours instead, or discard your
edits.

## Mock examples

![Reviews in the dark theme](evidence/card-dark.png)

![Reviews in the light theme](evidence/card-light.png)

![Reviews on a phone](evidence/card-phone.png)
