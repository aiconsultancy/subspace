# anti-slop provenance

- Upstream: https://github.com/dmmulroy/anti-slop
- Revision: 63dbb09f73438e550a6991dc6d778f979ffbf183
- Licence: MIT, kept in `anti-slop/LICENSE`. The vendored ESLint Stylistic
  rule keeps its own MIT licence in `anti-slop/vendor/eslint-stylistic/`.
- Adapted from the maintainers' other projects, which vendor the same
  revision. The Effect-specific rules were dropped: this app has no Effect.
  The generic rule implementations are the upstream source, unchanged.
- Upstream ships no npm package and asks consumers to copy the rules and
  adapt them. Its `*.test.ts` files were not copied.
- Runtime: `oxlint` and `@oxlint/plugins` are pinned to the same exact
  version in `package.json`. Oxlint loads `anti-slop/index.ts` as a JS plugin
  under Node, which strips the TypeScript types on import.

To update: fetch the new upstream revision, diff it against this directory,
keep the licence files, and run `pnpm lint`.
