/**
 * A `fetch` for one API call that reports how much of the request body has
 * been sent. `fetch` cannot report upload progress, so this sends the
 * request through XMLHttpRequest and answers with a `Response`. It goes to
 * the typed client as a request's `fetch`, so the token and the error
 * handling stay the client's.
 */

/** Bytes sent of the body, as the browser counts them. */
export type UploadProgress = (sent: number, total: number) => void;

/** Statuses whose response has no body, which `Response` refuses one for. */
const bodiless = new Set([101, 204, 205, 304]);

function headersOf(request: XMLHttpRequest) {
  const headers = new Headers();

  for (const line of request.getAllResponseHeaders().trim().split(/\r?\n/u)) {
    const colon = line.indexOf(":");

    if (colon > 0)
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }

  return headers;
}

/** A `fetch` that tells `onProgress` how much of the body has gone. */
export function progressFetch(onProgress?: UploadProgress) {
  return async (input: Request): Promise<Response> => {
    // The demo answers `fetch` in the page; this must not reach its host.
    if (import.meta.env.DEMO) return globalThis.fetch(input);

    input.signal.throwIfAborted();
    const body = await input.blob();
    input.signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const request = new XMLHttpRequest();

    request.open(input.method, input.url);

    for (const [name, value] of input.headers)
      request.setRequestHeader(name, value);

    request.upload.addEventListener("progress", (event) => {
      if (event.lengthComputable) onProgress?.(event.loaded, event.total);
    });
    // API answers are JSON, so the body is read as text.
    request.addEventListener("load", () => {
      resolve(
        new Response(
          bodiless.has(request.status) ? null : request.responseText,
          { status: request.status, headers: headersOf(request) },
        ),
      );
    });
    // As `fetch` does when no answer comes.
    request.addEventListener("error", () => {
      reject(new TypeError("The request got no answer."));
    });
    request.addEventListener("abort", () => {
      reject(new TypeError("The request was stopped."));
    });

    const stop = () => {
      reject(input.signal.reason);
      request.abort();
    };

    input.signal.addEventListener("abort", stop, { once: true });

    try {
      request.send(body);

      return await promise;
    } finally {
      input.signal.removeEventListener("abort", stop);
    }
  };
}
