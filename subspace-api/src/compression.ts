import { Effect } from "effect";
import { HttpEffect, HttpMiddleware, HttpServerRequest, HttpServerResponse } from "effect/http";
import { versionedApi } from "./middleware";

const compress = HttpMiddleware.compression({
  algorithms: ["gzip"],
  levels: { gzip: 6 },
  // Live events and managed file downloads have types outside this list.
  compressible: (type) =>
    /^(?:application\/(?:json|[^;]+\+json|javascript|wasm)|text\/(?:html|css|javascript)|image\/svg\+xml)(?:\s*;|$)/iu.test(
      type,
    ),
});

export const compressResponses = <E, R>(
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  HttpServerRequest.HttpServerRequest.use(({ headers, url }) => {
    const finish = HttpEffect.withPreResponseHandler(next, (request, response) => {
      if (response.headers["content-encoding"] === "gzip")
        return Effect.succeed(HttpServerResponse.removeHeader(response, "accept-ranges"));
      if (response.headers["content-encoding"] === "identity")
        return Effect.succeed(HttpServerResponse.removeHeader(response, "content-encoding"));
      // Revalidation and full replies to range requests still vary by encoding.
      if (
        response.status === 304 ||
        (request.headers.range !== undefined &&
          response.status === 200 &&
          response.headers["accept-ranges"] !== undefined)
      )
        return Effect.succeed(HttpServerResponse.setHeader(response, "Vary", "Accept-Encoding"));
      return Effect.succeed(response);
    });
    const path = url.split("?", 1)[0];
    return headers.range !== undefined ||
      /^multipart\//iu.test(headers["content-type"] ?? "") ||
      path === `${versionedApi}/chat/uploads`
      ? finish
      : compress(finish);
  });
