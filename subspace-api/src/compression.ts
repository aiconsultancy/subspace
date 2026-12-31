import { Effect } from "effect";
import { HttpEffect, HttpMiddleware, HttpServerRequest, HttpServerResponse } from "effect/http";

const compress = HttpMiddleware.compression({
  algorithms: ["gzip"],
  levels: { gzip: 6 },
  // Live events and managed file downloads have types outside this list.
  compressible: (type) =>
    /^(?:application\/(?:json|[^;]+\+json|javascript|wasm)|text\/(?:html|css|javascript)|image\/svg\+xml)(?:\s*;|$)/iu.test(
      type,
    ),
});

/** A range names bytes of the file itself, so it is answered as it is, and gzip offers none. */
export const compressResponses = <E, R>(
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpServerRequest.HttpServerRequest.use(({ headers }) =>
    headers.range === undefined
      ? compress(
          HttpEffect.withPreResponseHandler(next, (_request, response) =>
            Effect.succeed(
              response.headers["content-encoding"] === "gzip"
                ? HttpServerResponse.removeHeader(response, "accept-ranges")
                : response,
            ),
          ),
        )
      : next,
  );
