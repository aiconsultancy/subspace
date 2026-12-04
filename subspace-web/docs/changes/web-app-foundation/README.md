# Web app foundation

## Intent

The Subspace API had no browser client. This change adds `subspace-web/`, a React app the API
serves from its own origin, and everything the feature pages build on: tooling, themes, the
shell, sign-in, the API client, live updates, the mock API and the shared libraries. The feature
pages (issues, projects and documents, decisions, administration, reference tiles and the file
viewer) follow in a second change.

## Spec

- Look: Twilight Two by default whatever the system prefers, Subspace Channel Light as the light
  theme, the choice kept in `localStorage` and applied before first paint by an external script.
- Served by the API from `WEB_DIR`, same origin, so no CORS. App paths never shadow `/api/*`,
  `/health`, `/mcp` or `/openapi.json`. `/config.json` publishes the non-secret sign-in settings.
  Security headers and a CSP go on the app's responses only.
- Sign-in: WorkOS, Entra, development sign-in and workstation pairing. A paired browser keeps a
  non-extractable key in IndexedDB, registers its certificate with a one-time invite and signs a
  short-lived device token for each request, exactly as the desktop does. No API changes.
- Every page element of the planned feature pages is listed in per-page checklists; this change
  ships the shell pages (sign-in, pairing, awaiting access, problem, no access, not found) and
  placeholders for the rest.
- Lint: oxlint type-aware with warnings denied, all seven categories on, lists that may only
  shrink; tsrs type checking; convention checks for colours, focus outlines, route files, mock code
  in production output and the entry bundle's Brotli budget.

## Delivery

- `subspace-api`: `src/web.ts` (static serving, `/config.json`, headers), `WEB_DIR` and the
  `WEB_*` sign-in settings in `src/config.ts`, a web build stage in the Dockerfile (opt-in with
  `--build-arg WEB=build --build-context web=../subspace-web`; Compose turns it on).
- Installer: the payload carries `subspace-web`, `fleet_setup.py` copies it next to the API, and
  the outbound list names the npm registry.
- Checks: `scripts/check-push.py` routes `subspace-web/**` and `subspace-api/openapi.json` to
  `mise run check`; `.github/workflows/web.yml` runs the same on pull requests.

## Tasks

- [x] Tooling, lint, conventions, tests, mock mode
- [x] Themes, fonts, logo
- [x] Sign-in adapters including workstation pairing, checked against the real API code
- [x] API client, identity, live updates, shared UI set
- [x] Pure libraries for files, Office previews, reference keys and Markdown
- [x] API serving, image, installer, CI
- [ ] Feature pages (second change)

## Evidence

Mock mode at 1440x900, both themes: `evidence/`.
