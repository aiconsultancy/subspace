import { Cache, Data, Duration, Effect, Exit, FileSystem } from "effect";
import {
  HttpBody,
  HttpEffect,
  HttpPlatform,
  HttpServerRequest,
  HttpServerResponse,
  HttpStaticServer,
} from "effect/http";

type Coding = "br" | "gzip";
const acceptMember = /^([\w!#$%&'*+.^`|~-]+)(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/u;

function negotiate(header: string | undefined, supported: readonly Coding[]) {
  const weights = new Map<string, number>();
  for (const member of header?.toLowerCase().split(",") ?? []) {
    const match = acceptMember.exec(member.trim());
    if (match) weights.set(match[1]!, match[2] === undefined ? 1 : Number(match[2]));
  }
  const wildcard = weights.get("*");
  const identity = weights.get("identity") ?? (wildcard === 0 ? 0 : undefined);
  let choice: Coding | "identity" | undefined = identity === 0 ? undefined : "identity";
  // An unweighted identity is the fallback. For equal weights, prefer the server's order.
  let weight = identity ?? 0;
  for (const coding of supported) {
    const candidate = weights.get(coding) ?? wildcard ?? 0;
    if (candidate > 0 && (candidate > weight || (candidate === weight && choice === "identity"))) {
      choice = coding;
      weight = candidate;
    }
  }
  return choice;
}

function vary(response: HttpServerResponse.HttpServerResponse) {
  const current = response.headers.vary;
  if (
    current?.split(",").some((part) => ["*", "accept-encoding"].includes(part.trim().toLowerCase()))
  )
    return response;
  return HttpServerResponse.setHeader(
    response,
    "Vary",
    current ? `${current}, Accept-Encoding` : "Accept-Encoding",
  );
}

const notAcceptable = HttpServerResponse.empty({
  status: 406,
  headers: { Vary: "Accept-Encoding" },
});

// Compress after the route has finished building its response, including problem details.
export const compressJson = <E, R>(
  next: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Effect.gen(function* () {
    const { compression } = yield* HttpPlatform.HttpPlatform;
    return yield* HttpEffect.withPreResponseHandler(next, (request, response) => {
      const { body, headers, status } = response;
      if (
        body._tag !== "Uint8Array" ||
        body.contentLength < 1024 ||
        !/^(?:application\/json|[^;]+\+json)(?:\s*;|$)/iu.test(
          headers["content-type"] ?? body.contentType,
        ) ||
        status < 200 ||
        status === 204 ||
        status === 205 ||
        status === 206 ||
        status === 304 ||
        request.headers.range !== undefined ||
        headers["content-range"] !== undefined ||
        headers["content-encoding"] !== undefined ||
        /(?:^|,)\s*no-transform\s*(?:,|$)/iu.test(headers["cache-control"] ?? "")
      )
        return Effect.succeed(response);
      const coding = negotiate(request.headers["accept-encoding"], ["gzip"]);
      const varied = vary(response);
      if (coding === undefined)
        return Effect.succeed(
          HttpServerResponse.setBody(HttpServerResponse.setStatus(varied, 406), HttpBody.empty),
        );
      return coding === "identity"
        ? Effect.succeed(varied)
        : compression.compressResponse(varied, coding, { level: 1 });
    });
  });

const compressibleFile =
  /\.(?:html?|[cm]?js|css|json|map|svg|xml|txt|csv|md|ya?ml|wasm|webmanifest)$/iu;

class Asset extends Data.Class<{ path: string; tag: string; coding: Coding }> {}

export const compressedWebFiles = Effect.fnUntraced(function* (directory: string) {
  const platform = yield* HttpPlatform.HttpPlatform;
  const fs = yield* FileSystem.FileSystem;
  const cache = yield* Cache.makeWith(
    ({ path, coding }: Asset) =>
      Effect.gen(function* () {
        const bytes = yield* fs.readFile(path);
        const compressed = yield* platform.compression.compressResponse(
          HttpServerResponse.uint8Array(bytes),
          coding,
          { level: coding === "br" ? 5 : 6 },
        );
        const body = compressed.body;
        // The strong validator covers the encoded bytes, even if a compressor changes its output.
        if (body._tag !== "Uint8Array") return yield* Effect.die("Expected compressed file bytes.");
        const digest = yield* Effect.promise(() =>
          crypto.subtle.digest("SHA-256", new Uint8Array(body.body)),
        );
        return { body, tag: `"${Buffer.from(digest).toString("base64url")}-${coding}"` };
      }),
    {
      capacity: 128,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  // Supply the chosen representation before the static server evaluates preconditions.
  const make = (coding: Coding | "identity") =>
    HttpStaticServer.make({ root: directory, index: undefined }).pipe(
      Effect.provideService(HttpPlatform.HttpPlatform, {
        ...platform,
        fileResponse: Effect.fnUntraced(function* (path, options) {
          const response = yield* platform.fileResponse(path, options);
          if (!compressibleFile.test(path)) return response;
          const varied = vary(response);
          if (coding === "identity") return varied;
          const { body, tag } = yield* Cache.get(
            cache,
            new Asset({ path, tag: response.headers.etag!, coding }),
          );
          return HttpServerResponse.setHeaders(HttpServerResponse.setBody(varied, body), {
            "Content-Encoding": coding,
            ETag: tag,
          });
        }),
      }),
    );
  const files = {
    identity: yield* make("identity"),
    br: yield* make("br"),
    gzip: yield* make("gzip"),
  };
  return Effect.gen(function* () {
    const { headers } = yield* HttpServerRequest.HttpServerRequest;
    // Ranges and If-Range continue to refer to the unencoded file.
    const coding =
      headers.range !== undefined
        ? "identity"
        : negotiate(headers["accept-encoding"], ["br", "gzip"]);
    const response = yield* files[coding ?? "identity"];
    return coding === undefined &&
      (response.status === 200 || response.status === 304) &&
      response.headers.vary
      ? notAcceptable
      : response;
  });
});
