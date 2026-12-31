import { Effect } from "effect";
import { HttpEffect, HttpMiddleware, HttpServerRequest, HttpServerResponse } from "effect/http";

// Live events and managed file downloads have types outside this list.
const compressible = (type: string) =>
  /^(?:application\/(?:json|[^;]+\+json|javascript|wasm)|text\/(?:html|css|javascript)|image\/svg\+xml)(?:\s*;|$)/iu.test(
    type,
  );

const compress = HttpMiddleware.compression({ algorithms: ["gzip"], compressible });

/** A gzip reply is made as it is sent, so it has a weak tag and offers no ranges. A 304 repeats that tag. */
function matchEncoding(
  request: HttpServerRequest.HttpServerRequest,
  response: HttpServerResponse.HttpServerResponse,
) {
  if (response.headers["content-encoding"] === "gzip")
    return HttpServerResponse.removeHeader(response, "accept-ranges");
  if (response.status === 206 && compressible(response.headers["content-type"] ?? ""))
    return HttpServerResponse.setHeader(response, "Vary", "Accept-Encoding");
  if (response.status !== 304) return response;
  const { etag } = response.headers;
  const gzipped = request.headers["if-none-match"]?.includes(`W/${etag}`);
  return HttpServerResponse.setHeaders(response, {
    Vary: "Accept-Encoding",
    ...(gzipped && { ETag: `W/${etag}` }),
  });
}

/** HEAD is not compressed. It describes the file itself, with its length. */
export const compressResponses = <E, R>(
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) => {
  const reply = HttpEffect.withPreResponseHandler(next, (request, response) =>
    Effect.succeed(matchEncoding(request, response)),
  );
  return HttpServerRequest.HttpServerRequest.use(({ method }) =>
    method === "HEAD" ? reply : compress(reply),
  );
};
