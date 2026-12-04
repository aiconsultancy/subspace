import { Effect, Layer } from "effect";
import {
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
  HttpStaticServer,
} from "effect/http";
import type { Config } from "./config";

/**
 * The API's own paths. The web app never answers for them, so an unknown API path keeps the
 * API's 404 rather than receiving the app's `index.html`.
 */
const apiPath = /^\/(?:api|mcp|health|openapi\.json)(?:\/|$)/u;

/** Vite's content-hashed build output: a name changes whenever its content does. */
const assetPath = /^\/assets(?:\/|$)/u;

const immutable = "public, max-age=31536000, immutable";
const revalidate = "no-cache";

const workosHost = "api.workos.com";
const entraHost = "login.microsoftonline.com";

type SignInProvider =
  | { kind: "workos"; clientId: string; apiHostname: string | null }
  | { kind: "entra"; clientId: string; tenantId: string; scope: string }
  | { kind: "dev" };

/**
 * `GET /config.json`: the web app's sign-in settings, built from the API's own configuration and
 * public by nature, as the browser needs them before anyone signs in. Providers follow
 * AUTH_PROVIDERS and only those that accept sign-in are listed: WorkOS unless its sign-in is
 * turned off, development sign-in only where it is enabled. Never a secret: no API keys, signing
 * keys, database or IRC settings.
 */
export function clientConfig(options: Config) {
  const providers: SignInProvider[] = [];
  for (const name of options.providers) {
    if (name === "workos" && options.workos) {
      providers.push({
        kind: "workos",
        clientId: options.workos.clientId,
        apiHostname: options.web.workosApiHostname,
      });
    }
    if (name === "entra" && options.entra) {
      providers.push({
        kind: "entra",
        clientId: options.entra.clientId,
        tenantId: options.entra.tenantId,
        scope: options.web.entraScope ?? `api://${options.entra.audience}/${options.entra.scope}`,
      });
    }
    if (name === "dev" && options.dev) providers.push({ kind: "dev" });
  }
  return { version: 1, providers, pairing: options.providers.has("pairing") };
}

/**
 * The security headers of the app's pages and files. The policy allows the app's own origin and
 * the sign-in hosts the browser itself talks to:
 *
 * - AuthKit JS signs in by navigating to the AuthKit host and exchanges codes and refresh tokens
 *   with `fetch` to `https://<host>/user_management/authenticate`: `connect-src`.
 * - MSAL exchanges refresh tokens at the Entra token endpoint (`connect-src`) and, once the
 *   refresh token has expired, renews silently in a hidden iframe on the Entra host
 *   (`frame-src`) that returns to the app's own redirect page, which must stay frameable by the
 *   app itself: `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, not `DENY`.
 * - `Cross-Origin-Opener-Policy: same-origin-allow-popups` isolates the app from pages that open
 *   it while keeping the opener link to a sign-in popup the app opens, which MSAL's popup flow
 *   reads; plain `same-origin` would sever it.
 */
export function appHeaders(options: Config): Record<string, string> {
  const hosts = [
    ...(options.workos ? [`https://${options.web.workosApiHostname ?? workosHost}`] : []),
    ...(options.entra ? [`https://${entraHost}`] : []),
  ];
  const withHosts = (sources: string) => [sources, ...hosts].join(" ");
  return {
    "Content-Security-Policy": [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self'",
      `connect-src ${withHosts("'self'")}`,
      `frame-src ${withHosts("'self' blob:")}`,
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'self'",
    ].join("; "),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-Frame-Options": "SAMEORIGIN",
    "Permissions-Policy":
      "accelerometer=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), usb=()",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  };
}

/** `GET /config.json`, on the main listener whether or not it serves the app. Never cached. */
export function clientConfigRoute(options: Config) {
  const body = clientConfig(options);
  return HttpRouter.add("GET", "/config.json", () =>
    Effect.succeed(
      HttpServerResponse.jsonUnsafe(body, {
        headers: { "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" },
      }),
    ),
  );
}

const isRouteNotFound = (error: HttpServerError.HttpServerError) =>
  error.reason._tag === "RouteNotFound";

/**
 * Serves the built web app from `directory` at `/` for GET and HEAD, behind every API route:
 *
 * - a file that exists is served, with conditional and range requests;
 * - any other path outside `/assets/` is an app route and gets `index.html`, so the app's own
 *   router handles deep links such as `/issues/ABC-1`;
 * - a missing file under `/assets/` is a plain 404, so a stale page never runs HTML as script;
 * - an API path the API does not route keeps the API's own 404;
 * - directories are never listed, and paths cannot leave `directory`.
 *
 * Hashed assets are cached for a year; `index.html` and the unhashed public files are
 * revalidated on every use, so a new build is picked up at the next load. Every answer carries
 * `headers`, the app's security headers.
 */
export function webAppRoutes(directory: string, headers: Record<string, string>) {
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const files = yield* HttpStaticServer.make({ root: directory, index: undefined });
      const handler = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = request.url.split("?", 1)[0]!;
        if (apiPath.test(path)) {
          return yield* new HttpServerError.HttpServerError({
            reason: new HttpServerError.RouteNotFound({ request }),
          });
        }
        const asset = assetPath.test(path);
        const response = yield* files.pipe(
          Effect.catchIf(isRouteNotFound, () =>
            asset
              ? Effect.succeed(HttpServerResponse.text("Not Found", { status: 404 }))
              : files.pipe(
                  Effect.provideService(
                    HttpServerRequest.HttpServerRequest,
                    request.modify({ url: "/index.html" }),
                  ),
                ),
          ),
        );
        return HttpServerResponse.setHeaders(response, {
          ...headers,
          "Cache-Control": asset && response.status < 400 ? immutable : revalidate,
        });
      });
      yield* router.add("GET", "/*", handler);
    }),
  );
}
