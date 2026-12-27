/**
 * The demo's API: the app's own `fetch` calls are answered in the page. No
 * service worker is involved, so none stays behind to answer for the site
 * that hosts the demo, and nothing for the API reaches its server.
 */
import { respond } from "./respond.ts";

/** What the API serves on the app's origin, whatever folder the app is in. */
export function isForApi(url: string, origin: string) {
  const target = new URL(url);

  return (
    target.origin === origin &&
    (target.pathname.startsWith("/api/") ||
      target.pathname === "/config.json" ||
      target.pathname === "/health")
  );
}

/** Answers as `fetch` does: aborts reject, and stop a body still arriving. */
export async function answerInPage(request: Request) {
  const { signal } = request;
  const aborted = Promise.withResolvers<never>();

  const stop = () => {
    aborted.reject(signal.reason);
  };

  signal.throwIfAborted();
  signal.addEventListener("abort", stop, { once: true });

  try {
    const response = await Promise.race([
      respond(request, { readOnly: true }),
      aborted.promise,
    ]);

    if (response.type === "error") throw new TypeError("Failed to fetch");

    if (response.body === null) return response;

    return new Response(
      response.body.pipeThrough(new TransformStream(), { signal }),
      response,
    );
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** Puts the in-page API in front of `fetch`; other requests go on as before. */
export function installInPageApi() {
  const network = globalThis.fetch;

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);

    return isForApi(request.url, globalThis.location.origin)
      ? answerInPage(request)
      : network(request);
  };
}
