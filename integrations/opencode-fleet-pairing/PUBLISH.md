# Publish the OpenCode plugin

Publish from a stable desktop release containing the scoped fleet package
and terminal launcher. The package takes its version from that release in
the workflow checkout. Keep the name and repository URL in the package
manifest aligned with npm. Merge the plugin and its package check before
this workflow. Pull requests run the build and tests without release access.
The job summary and package `gitHead` record the tagged source commit.
Provenance identifies the workflow run on `main`.

1. Run **Publish OpenCode fleet plugin** on `main` for the published
   `subspace-desktop-vX.Y.Z` tag. Leave publishing unchecked to build and
   test the tarball without npm permissions. For a new package, an authorised
   maintainer of the `@aiconsultancy` npm scope must initialise it once.
   Download and inspect the `plugin` artifact, then publish the verified
   first release with `npm publish ./plugin.tgz --access public --ignore-scripts`.
2. Configure a [trusted publisher](https://docs.npmjs.com/trusted-publishers/)
   for `aiconsultancy/subspace`, workflow `publish-opencode.yml` and environment
   `opencode-npm`. Restrict this GitHub environment to `main` and require
   maintainer approval. Do not store an npm token in the repository.
3. For each newer version, run the workflow on `main` with the published
   desktop tag and publishing checked. The workflow verifies the tag, commit and
   manifest, runs the plugin tests, builds the tarball and publishes it with
   provenance. Do not republish a version or move the latest tag backwards.
4. In a clean profile run `opencode plugin add @aiconsultancy/subspace-fleet@latest`.
   Confirm **Pair a Subspace fleet…** appears under **Add server** and run
   `npx @aiconsultancy/subspace-fleet --help` to check the launcher.
