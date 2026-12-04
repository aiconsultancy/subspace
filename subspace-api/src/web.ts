import { Effect, Layer } from "effect";
import {
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse,
  HttpStaticServer,
} from "effect/http";

/**
 * The API's own paths. The web app never answers for them, so an unknown API path keeps the
 * API's 404 rather than receiving the app's `index.html`.
 */
const apiPath = /^\/(?:api|mcp|health|openapi\.json)(?:\/|$)/u;

/** Vite's content-hashed build output: a name changes whenever its content does. */
const assetPath = /^\/assets(?:\/|$)/u;

const immutable = "public, max-age=31536000, immutable";
const revalidate = "no-cache";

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
 * revalidated on every use, so a new build is picked up at the next load.
 */
export function webAppRoutes(directory: string) {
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
        return HttpServerResponse.setHeader(
          response,
          "Cache-Control",
          asset && response.status < 400 ? immutable : revalidate,
        );
      });
      yield* router.add("GET", "/*", handler);
    }),
  );
}
