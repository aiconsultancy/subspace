# Subspace web

The browser client for the Subspace tracker: issues, projects, documents,
decisions, people and access. The Subspace API serves the built app from the
same origin, so a deployment needs no separate web server.

Built with React 19, TanStack Router and Query, Tailwind CSS 4 and
shadcn/ui, bundled by Vite.

## Requirements

[mise](https://mise.jdx.dev). It installs the pinned Node (26.5.0) and pnpm
(11.29.0) from `mise.toml`.

```sh
mise install
mise run deps
```

## Running

Against a local API:

```sh
make stack-up        # from the repository root: API and database
mise run dev         # http://localhost:5173
```

Vite proxies `/api`, `/health` and `/config.json` to the API on
`http://127.0.0.1:3000`.

Without an API, in mock mode:

```sh
mise run dev:mock
```

Mock mode serves the API from the browser with MSW and sample data. Mock
code is only in mock builds; the production build is checked for it.

## Checks

```sh
mise run format      # fix formatting and the fixable lint rules
mise run check       # lint, conventions, type check, tests, builds
mise run e2e         # Playwright
```

`mise tasks ls` lists every task. [docs/development.md](docs/development.md)
explains the tooling and the lint rules; [AGENTS.md](AGENTS.md) has the rules
for writing code here.

## Building

```sh
pnpm install --frozen-lockfile
pnpm build
```

The output is `dist/`: `index.html`, hashed files under `dist/assets/`, and
the files from `public/`. The build needs no environment variables; runtime
settings come from the API's `/config.json`.

After an API change, regenerate the API types from
`../subspace-api/openapi.json`:

```sh
mise run api-types
```
