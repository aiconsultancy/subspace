# Development

This page covers the tooling of the web app: the commands, the type check,
the lint and format rules and why each disabled rule is disabled, and the
project conventions that the tools cannot express. The rules for writing
code are in [`AGENTS.md`](../AGENTS.md).

## Commands

The toolchain is pinned in `mise.toml`: Node 26.5.0 and pnpm 11.29.0. Run
everything through mise (or the `Makefile`, which forwards to it), so the
pinned versions are used.

| Command              | What it does                                                                                                     |
| -------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `mise run deps`      | `pnpm install --frozen-lockfile`.                                                                                |
| `mise run dev`       | Vite on port 5173. `/api`, `/health` and `/config.json` go to the API on `http://127.0.0.1:3000`.                |
| `mise run dev:mock`  | Vite in mock mode: the API is served in the browser by MSW.                                                      |
| `mise run build`     | Production build into `dist/`, then the `dist` check.                                                            |
| `mise run test`      | Vitest, both projects (app and scripts).                                                                         |
| `mise run e2e`       | Playwright against its own dev server on port 5179.                                                              |
| `mise run api-types` | Regenerates `src/lib/api/generated/schema.d.ts` from `../subspace-api/openapi.json`.                             |
| `mise run format`    | Applies the fixable lint rules and Oxfmt until nothing changes.                                                  |
| `mise run fmt-check` | Oxfmt in check mode.                                                                                             |
| `mise run oxlint`    | The lint-list check, then Oxlint, type-aware, warnings denied.                                                   |
| `mise run lint`      | `oxlint` and `fmt-check`.                                                                                        |
| `mise run typecheck` | tsrs on `tsconfig.app.json` and `tsconfig.node.json`.                                                            |
| `mise run check`     | Everything CI runs: lint, conventions, typecheck, tests, the production, mock and demo builds with their checks. |

`pnpm typecheck:tsc` runs the same type check with `tsc` from TypeScript 7.
It is there to compare the two compilers; `check` uses tsrs.

`pnpm build:demo` builds the public, read-only demo and `pnpm check:demo` also
checks it; see [the public demo](../README.md#the-public-demo).
`node scripts/serve-mock-api.ts` serves the mock API over HTTP to other
clients.

The build needs no environment variables. `pnpm install --frozen-lockfile &&
pnpm build` gives `dist/index.html`, hashed files under `dist/assets/` and the
unhashed files from `public/`.

## Package manager

`pnpm-workspace.yaml` holds the pnpm settings:

- `minimumReleaseAge: 1440`: a version must be a day old before pnpm installs
  it.
- `saveExact`: every dependency is pinned to one version.
- `strictDepBuilds: true` with `allowBuilds`: an install fails on a package
  whose install script has not been decided. `msw` is listed as `false`: its
  install script copies the service worker into the project, and the mock
  build serves the worker from `node_modules` instead (see `vite.config.ts`).

`.pnpmfile.cjs` gives `openapi-typescript` its own TypeScript 5.9. The
generator calls the classic compiler API (`ts.factory`), which TypeScript 7
no longer has; `overrides` and `packageExtensions` cannot replace a peer
dependency with a direct one, and the hook can. The lockfile records a
checksum of the hook, so an install without `.pnpmfile.cjs` fails with
`ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`. Anything that installs the app (a
container build, for example) must copy `package.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml` and `.pnpmfile.cjs`.

## Type check

The type checker is tsrs (`7.1.0-beta.tsrs4`), a TypeScript 7 compatible
checker. It checks `.tsx` as well as `.ts`: `scripts/typecheck-negative.test.ts`
writes a component with a wrong prop type and fails unless both tsrs and `tsc`
report TS2322 and exit non-zero.

`tsconfig.base.json` holds the compiler options for both programs. Beyond
`strict` it sets `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
`noImplicitReturns`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature`,
`noFallthroughCasesInSwitch`, `noUnusedLocals`, `noUnusedParameters`,
`verbatimModuleSyntax`, `isolatedModules` and `erasableSyntaxOnly` (Node
strips the types of the scripts, so they may use only erasable syntax).

- `tsconfig.app.json`: `src/`, with DOM types and the `@/*` path alias.
- `tsconfig.node.json`: `scripts/`, `e2e/` and the config files, with Node
  types.
- `tsconfig.json`: references both, and repeats the `@/*` path so the shadcn
  CLI resolves aliases.

## Lint and format

Oxlint (`.oxlintrc.json`) and Oxfmt (`.oxfmtrc.json`). The setup is adapted
from the maintainers' other projects.

All seven categories (correctness, suspicious, pedantic, style, perf,
restriction, nursery) are at `error`, and Oxlint runs with `--type-aware
--deny-warnings`. Type-aware rules run through tsrs, which Oxlint finds on
its own.

Plugins: eslint, typescript, unicorn, oxc, react, jsx-a11y, import, promise,
vitest, and the `anti-slop` JS plugin in `tools/oxlint/` (see
`tools/oxlint/PROVENANCE.md`). Oxlint loads that plugin from TypeScript source
under Node 26.

Oxlint and `@oxlint/plugins` are pinned to 1.94.0. Oxlint 1.96.0 asks the
type checker for a rule that tsrs4 does not know, and type-aware linting
fails. Move both together, and only to a version that works with the pinned
tsrs.

### Structure of `.oxlintrc.json`

- The top-level `rules` block is the lenient base.
- The **general set** is the one override with an empty `excludeFiles`. It
  covers `src/`, `scripts/`, `e2e/` and the config files and holds the strict
  rules. The empty `excludeFiles` marks it for the lint-list check and the
  formatter; it exempts no file.
- **Structural overrides** turn rules off for a kind of file. They may only
  turn rules off:
  - tests (`e2e/**`, `scripts/**/*.test.ts`, `src/**/*.test.{ts,tsx}`,
    `src/test/**`): the type-contract, ceiling and strict style rules that
    fight arrange-act-assert code. They must turn every ceiling rule off.
  - Node code (`*.config.ts`, `e2e/**`, `scripts/**`): Node built-ins and
    `console.log` are allowed there.
  - config files (`*.config.ts`): Vite, Vitest and Playwright want a default
    export.
  - generated UI (`src/components/ui/**`): shadcn components are generated
    and kept close to upstream, so the rules that would rewrite them on every
    regeneration (import sorting and style, namespace imports, prop
    spreading, several components per file, non-component exports) are
    off.
- **Exception lists** turn one or more rules off for literal, sorted file
  paths, because those files hold places that must stay as they are:
  - `src/test/setup.ts` registers global hooks, so it has no top-level
    `describe`.
  - `src/lib/format/fx-hash.ts` ports a hash function whose algorithm is
    bit operations, so `eslint/no-bitwise` is off there.
- **Ceiling lists** set one ceiling rule to a higher `max` for literal,
  sorted file paths. There are none today.

Generated files are ignored: `src/routeTree.gen.ts`,
`src/lib/api/generated/**`, and the build and report folders.

### Ceilings

Outside tests: at most 250 lines in a function (blank lines and comments not
counted), 60 statements, 6 parameters, block depth 6, complexity 40, 6
nested calls and 3 classes in a file. Files have at most 600 lines, blank
lines and comments not counted.

### List policy: lists may only shrink

`mise run oxlint` first runs `scripts/check-lint-lists.ts`. It puts every
override into exactly one kind (general set, structural, ceiling list,
exception list) and fails on an override of no kind. It also fails when:

- a structural override turns a rule on or (for tests) leaves a ceiling on;
- a listed path does not exist, is a pattern, is a test, or the list is not
  unique and sorted;
- an exception-list file has no finding of its rule with the rule turned on,
  or an exception-list rule is not on in the general set;
- a ceiling-list file no longer exceeds the general limit, or the list's
  `max` is above the largest value in its files;
- Oxlint fails, gives no output, or reports fewer files or rules than it was
  given. A missing result is never read as "no finding".

So when a change repairs a listed place, the same change must remove the
file from the list. A new file, or one that is not listed, meets the general
rules. Do not add files to a list to get a change through: fix the code. A
new list needs a reason in this file and agreement in review.

### Formatting

`mise run format` (`scripts/format.ts`) repeats three steps until a round
changes nothing, at most four rounds:

1. six type-aware lint fixes: `eslint/capitalized-comments`,
   `typescript/array-type`, `typescript/consistent-indexed-object-style`,
   `typescript/prefer-readonly`, `unicorn/no-hex-escape`,
   `unicorn/numeric-separators-style`, each with the options the general
   set gives it (`eslint/capitalized-comments` leaves the continuation lines
   of a multi-line comment alone);
2. the statement-spacing rule from the `anti-slop` plugin;
3. `oxfmt --write`.

It never applies suggestions or dangerous fixes, and it fails when a
selected finding cannot be fixed. Run it before committing; the pre-commit
hook and CI only check.

### Schema library

The app has no schema library. `eslint/no-restricted-imports` rejects `zod`
and its subpaths. Request and response types come from the generated
OpenAPI types; the few values that arrive untyped (search parameters,
`/config.json`, `localStorage`) are read with small readers in `src/lib` that
take `unknown` and return a typed value or `undefined`. That keeps the entry
chunk small and leaves one source of truth for API types.

### Configured rules

- `eslint/new-cap` allows `GET`, `POST`, `PUT`, `PATCH` and `DELETE`: the
  API client's methods are named after the HTTP methods.
- `eslint/sort-imports` sets `ignoreDeclarationSort`: the order of import
  declarations is the order modules are evaluated, so only the names inside
  one import are sorted.
- `unicorn/filename-case` accepts kebab-case and PascalCase (components),
  and ignores TanStack Router's file-route names (`__root.tsx`, `_shell.tsx`,
  `$issueKey.tsx`).
- `typescript/only-throw-error` allows TanStack Router's `redirect()` and
  `notFound()` results, which the router expects to be thrown.
- `eslint/no-console` allows `info`, `warn` and `error` in the app; Node
  scripts may also log.
- `eslint/no-duplicate-imports` allows a separate `import type`, which
  `typescript/consistent-type-imports` asks for.
- `import/no-unassigned-import` allows CSS and the Vitest matcher set-up.
- `vitest/prefer-lowercase-title` ignores the top-level `describe`, which
  names the unit under test.
- `typescript/strict-boolean-expressions` allows nullable booleans, strings
  and numbers.
- `unicorn/no-useless-undefined` does not check arguments: an explicit
  `undefined` argument can change `arguments.length`.

### Rules that are off, and why

Each rule below is off in the general set. Turning one on is welcome when
the codebase can take it; turning another off needs a line here.

Style rules that contradict another rule or the formatter:

- `eslint/curly`: single-statement `if` bodies without braces are house style
  (for example `if (!value) return;`).
- `eslint/no-ternary`, `eslint/no-nested-ternary`: ternaries are the normal way
  to choose a value in JSX. `unicorn/no-nested-ternary` is on and allows one
  parenthesised level.
- `eslint/no-negated-condition`: `unicorn/no-negated-condition` is on and
  covers the same cases.
- `eslint/func-style`: components and helpers are function declarations,
  callbacks are arrows; the rule allows only one.
- `eslint/id-length`: `a`/`b` in comparators and `x` in short callbacks read
  better than longer names.
- `eslint/no-magic-numbers`: it reports every port, timeout and HTTP status;
  named constants are used where a number has a meaning.
- `eslint/sort-keys`: object keys follow meaning (route options, query
  options), not the alphabet.
- `eslint/no-plusplus`, `eslint/no-continue`: plain loops use both, and the
  alternatives are harder to read.
- `eslint/prefer-destructuring`: with `noUncheckedIndexedAccess`, `const x =
  list[0]` and destructuring give the same type, and the rule's repair often
  reads worse.
- `eslint/prefer-named-capture-group`: short positional regexes are clearer;
  named groups are used where a match has several parts.
- `eslint/init-declarations`: `let` assigned in branches is checked by the
  compiler's definite-assignment analysis.
- `eslint/default-case`: `typescript/switch-exhaustiveness-check` is on and
  reports a `switch` over a union that misses a member; one that covers every
  member needs no `default`.
- `unicorn/import-style`: it wants a default import of `node:path`; the code
  uses named imports throughout.
- `unicorn/number-literal-case`: it wants upper-case hex digits, and Oxfmt
  writes them in lower case.
- `unicorn/prefer-spread`: it turns `Array.from(text)` into `[...text]`, which
  `typescript/no-misused-spread` reports.

Rules the compiler or a type-aware rule already covers:

- `eslint/no-redeclare`: TypeScript reports redeclarations, and the rule
  reports a type and a value of the same name.
- `eslint/require-await`: `typescript/require-await` is the type-aware form.
- `eslint/no-useless-return`: with `noImplicitReturns`, a function that
  returns `T | undefined` ends with a bare `return;`, which this rule reports.
- `typescript/consistent-return`: `noImplicitReturns` does this check, and the
  rule conflicts with `unicorn/no-useless-undefined`.
- `typescript/explicit-function-return-type`,
  `typescript/explicit-module-boundary-types`: return types are inferred;
  exported API types come from the generated schema and are stated where it
  matters.
- `typescript/prefer-readonly-parameter-types`: it reports every DOM, React
  and library type, which cannot be made deeply read-only.

Rules that contradict how the code is written:

- `eslint/no-undefined`: the only repair writes `void 0`.
- `eslint/no-void`: `void promise` marks a promise that is deliberately not
  awaited, which `typescript/no-floating-promises` asks for.
- `unicorn/no-null`: React components return `null` to render nothing, and
  DOM and JSON values use `null`.
- `typescript/no-invalid-void-type`: Oxlint reports `void` as a type argument,
  such as `Promise<void>` in mutation and resolver types, under every option.
- `typescript/parameter-properties`: the app has almost no classes; the
  repair changes the order in which fields are initialised.
- `oxc/no-async-await`, `oxc/no-optional-chaining`,
  `oxc/no-rest-spread-properties`: these are for runtimes without the syntax;
  the app targets current browsers and uses it on purpose.
- `oxc/no-map-spread`: the repair mutates the mapped objects, which breaks
  immutable updates and query-cache data.
- `import/exports-last`, `import/group-exports`: exports sit next to their
  declarations.
- `import/no-named-export`, `import/prefer-default-export`: named exports are
  the rule (`import/no-default-export` is on), so these contradict it.

React rules:

- `react/react-in-jsx-scope`: the automatic JSX runtime needs no `React`
  import.
- `react/jsx-no-literals`: the app is in one language and has no
  translation layer; text lives in JSX.
- `react/forbid-component-props`: `className` on components is how shadcn
  and Tailwind compose styles.
- `react/jsx-max-depth`: layout markup nests deeper than the rule's limit;
  component size is bounded by the function ceilings.

Vitest rules:

- `vitest/no-hooks`, `vitest/require-hook`: `beforeEach`/`afterEach` are
  used for MSW handlers and clean-up; the two rules contradict each other.
- `vitest/no-importing-vitest-globals`: globals are off, so tests import
  `describe`, `it` and `expect`.
- `vitest/prefer-called-once`: it contradicts `vitest/prefer-called-times`;
  tests write `toHaveBeenCalledTimes(1)`.
- `vitest/prefer-describe-function-title`: it contradicts `vitest/valid-title`
  for top-level titles that name a module.
- `vitest/prefer-expect-assertions`: tests do not count assertions; async
  assertions are awaited.
- `vitest/prefer-to-be-falsy`, `vitest/prefer-to-be-truthy`: `toBe(false)`
  and `toBe(true)` are exact; the preferred matchers are looser.
- `vitest/require-test-timeout`: the default timeout applies; a test that
  needs more says so.

## Conventions

`mise run check` runs `scripts/conventions/run.ts`, which checks what the
lint rules cannot:

| Check           | What fails                                                                                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `case-clash.ts` | Two paths that differ only by case (they break on macOS and Windows).                                                                                                                                                     |
| `colours.ts`    | A hex or colour-function literal, a CSS named colour, or a Tailwind palette class (`bg-zinc-800`, `text-white`) anywhere but `src/styles/theme.css` and the mock fixtures (label colours are data).                       |
| `focus.ts`      | A class list that hides the outline and sets `focus-visible:outline-N` without `focus-visible:outline-solid` (Tailwind 4 then shows no ring).                                                                             |
| `routes.ts`     | A route file with JSX, an export other than `Route` and types, or a component import used outside `component`, `pendingComponent`, `errorComponent` or `notFoundComponent` (it would pull the page into the eager chunk). |
| `api-types.ts`  | `schema.d.ts` differs from what `openapi.json` generates, or is over 2 MiB.                                                                                                                                               |

`check:dist` builds the app, the mock build and the demo.
`scripts/conventions/check-dist.ts` checks the first two:

- the production build has `index.html`, hashed assets, no mock marker, no
  fixture e-mail domain and no `mockServiceWorker.js`;
- the JavaScript and CSS that `index.html` loads fit the
  [entry budget](../scripts/conventions/check-dist.ts) after Brotli compression
  at quality 11;
- no style sheet holds a font as a `data:` URL, which the API's
  `font-src 'self'` refuses, and the entry declares no font beyond basic
  Latin (`src/styles/all-fonts.css` loads those later);
- the mock build (`dist-mock/`) has the marker and the worker.

`scripts/check-demo.ts` checks the demo (`dist-demo/`), built for
`/subspace/demo/`: it has the marker but no worker and no web manifest, asks
not to be indexed, loads nothing from outside its folder and lists its pages
in `route-prefixes.json`.

Each check has unit tests next to it, and `theme-contrast.test.ts` checks
that both themes define the same tokens and that text pairs meet 4.5:1.

The sample pictures carry no marker, so `check:dist` looks for their bytes, as
files or inlined: none in the production build, and every one in the mock
build.

## API types

`src/lib/api/generated/schema.d.ts` is generated by `openapi-typescript`
from `../subspace-api/openapi.json` and committed. After an API change, run
`mise run api-types` and commit the result with the change. The conventions
check fails when the file is out of date, and when it is over 2 MiB. The
repository's 1,024 KB large-file hook leaves this one generated file out, so
the conventions check is what keeps it bounded. It is about 1 MB.

`/config.json` is not in the OpenAPI document; its type is written by hand
in the runtime-config module.

## Tests

- Unit and component tests: Vitest with two projects. `app` runs
  `src/**/*.test.{ts,tsx}` in jsdom with `src/test/setup.ts`; `scripts` runs
  `scripts/**/*.test.ts` in Node. `TZ` is UTC.
- Time limits: Testing Library's `findBy*` and `waitFor` wait up to 5 seconds
  (`src/test/setup.ts`) and an `app` test may take 15 (`testTimeout` in
  `vite.config.ts`). A page's first render can take 2 seconds when other work
  loads the machine, so the library's own 1 second is too short. The test
  limit stays well above the wait, so a missing element fails with Testing
  Library's message, which names it, and not with a bare test timeout. Some
  issue and document tests still set an older, longer wait for their page to
  open. Do not add more: if 5 seconds is not enough, change the shared wait.
- Network: MSW, with the same handlers as `pnpm dev:mock`
  (`src/mocks/handlers/`), as the admin persona with no latency. Tests switch
  persona or API mode with `setPersona` and `setApiMode`, inject a failure
  with `failNext`, or override a route with `server.use(...)`; the state is
  reset after each test. The server fails on any unhandled request. The
  sample clock of mock mode does not run in unit tests.
- Helpers in `src/test/`: `renderApp(path, { persona, api })` in
  `render.tsx` renders the whole app at an address, signed in through
  development sign-in (`persona: null` stays signed out), and
  `renderWithProviders` renders one component inside the app's providers;
  `renderWithRouter` in `router.tsx` renders a component that only links;
  `createTestServices` and `signInAs` in `services.ts` build signed-in
  services for integration tests. The live transport is idle and query
  retries do not wait.
- Accessibility: `jest-axe`, as `await expect(axe(container)).resolves.toHaveNoViolations()`.
- jsdom has no `<dialog>` methods; `src/test/dialog.ts` adds them.
- End-to-end: Playwright, Chromium, its own mock-mode dev server on port
  5179 so it never reuses another server on 5173 and needs no API. Tests sign
  in with `?as=<persona>&latency=0`. `e2e/shell.test.ts` runs axe
  (`@axe-core/playwright`) over the shell in both themes and walks the
  keyboard paths. The `demo` project runs `e2e/demo.test.ts` against a demo
  build in a folder, served by `scripts/serve-demo.ts` on the first port plus
  1,000. Its tests fail on any request outside that folder.

## The chat client

`src/lib/irc/` is the client for a fleet's IRC server. `ChatClient` is what
the app uses; it knows the network only by `OpenLines`
(`lines-transport.ts`), so another route to the server can take the place of
the WebSocket. The password is issued for each connection and never kept.
`src/integrations/chat/fleet-chats.ts` holds one client for each fleet and
closes them all on sign-out and when the person's access changes.

The desktop app has its own client in Rust. Both must show the same thing:

- `src/lib/irc/conversations/*.json` holds what a server sends and, in the
  `expect` steps, what a client then shows. `conversations.test.ts` runs them
  here, and `conversations.rs` of `subspace-irc-core` runs them in the desktop
  app. The desktop app decides what is right. To change a conversation, edit
  its steps, set new `expect` steps to `null`, and let the desktop app write
  them, in `subspace-desktop/`. Then run `pnpm format` here, for the desktop app
  lays the files out in its own way:

  ```sh
  UPDATE_CONVERSATIONS=1 cargo test -p subspace-irc-core conversations
  ```

- `pnpm check:irc` runs the client against the real server image in
  `../subspace-irc`, a lost connection included. It needs Docker and takes
  about half a minute, so no hook runs it. Run it after a change to
  `src/lib/irc/` or to the image.

`src/mocks/irc-server.ts` stands in for the server: in mock mode and in tests
behind MSW's WebSocket, and in the public demo inside the page
(`src/mocks/in-page-chat.ts`).

## Sample data

Mock mode, the tests and the public demo share one set of data that tells one
story. Read [Sample data](sample-data.md) before you add to it or choose a
record to show.

## Hooks

`prek.toml` runs `fmt-check`, `oxlint` and `typecheck` on commits that
touch the web app, plus gitleaks. Do not skip hooks; fix what they report.
