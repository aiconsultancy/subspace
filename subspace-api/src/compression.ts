import { Effect } from "effect";
import { HttpEffect, HttpMiddleware, HttpServerRequest, HttpServerResponse } from "effect/http";

const compress = HttpMiddleware.compression({
  algorithms: ["gzip"],
  // Live events and managed file downloads have types outside this list.
  compressible: (type) =>
    /^(?:application\/(?:json|[^;]+\+json|javascript|wasm)|text\/(?:html|css|javascript)|image\/svg\+xml)(?:\s*;|$)/iu.test(
      type,
    ),
});

/** HEAD keeps the length of the file itself. A gzip reply is made as it is sent, so it offers no ranges. */
export const compressResponses = <E, R>(
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpServerRequest.HttpServerRequest.use(({ method }) =>
    method === "HEAD"
      ? next
      : compress(
          HttpEffect.withPreResponseHandler(next, (_request, response) =>
            Effect.succeed(
              response.headers["content-encoding"] === "gzip"
                ? HttpServerResponse.removeHeader(response, "accept-ranges")
                : response,
            ),
          ),
        ),
  );
