import { AuthenticationRequiredError } from "@/lib/auth/adapter.ts";
import { apiErrorFor } from "@/lib/api/errors.ts";
import { SseParser } from "./sse-parser.ts";

import type { SseEvent } from "./sse-parser.ts";

/**
 * Opens one connection to `GET /api/v1/updates`. Resolves when the server
 * ends the stream (it does within three minutes), rejects with an
 * `ApiError` for an HTTP or network failure (or `AuthenticationRequiredError`
 * when there is no token), and ends quietly when `signal` aborts.
 * `onActivity` runs for every chunk, keepalives included.
 */
export interface UpdateTransport {
  readonly open: (request: UpdateRequest) => Promise<void>;
}

export interface UpdateRequest {
  readonly projectKeys: readonly string[];
  /** The ID of an event: the server sends what came after it, if it still can. */
  readonly after?: string | undefined;
  readonly signal: AbortSignal;
  readonly onEvent: (event: SseEvent) => void;
  readonly onActivity: () => void;
}

async function readBody(response: Response) {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

/**
 * The real transport. `EventSource` cannot send a bearer token, so this is
 * `fetch` with a streamed body and the parser above.
 */
export function createFetchTransport(
  getAccessToken: () => Promise<string>,
): UpdateTransport {
  return {
    async open({ projectKeys, after, signal, onEvent, onActivity }) {
      const url = new URL("/api/v1/updates", globalThis.location.origin);

      url.searchParams.set("badges", "true");

      for (const key of projectKeys) url.searchParams.append("project", key);

      let token: string;

      try {
        token = await getAccessToken();
      } catch (error) {
        if (error instanceof AuthenticationRequiredError) throw error;

        throw apiErrorFor(0, null);
      }

      let response: Response;

      try {
        response = await fetch(url, {
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${token}`,
            ...(after !== undefined && { "Last-Event-ID": after }),
          },
          cache: "no-store",
          signal,
        });
      } catch {
        if (signal.aborted) return;

        throw apiErrorFor(0, null);
      }

      if (!response.ok || !response.body)
        throw apiErrorFor(
          response.status,
          await readBody(response),
          response.headers.get("X-Correlation-Id"),
        );

      const parser = new SseParser(onEvent);

      try {
        await response.body.pipeThrough(new TextDecoderStream()).pipeTo(
          new WritableStream<string>({
            write(chunk) {
              onActivity();
              parser.push(chunk);
            },
          }),
          { signal },
        );
      } catch {
        if (signal.aborted) return;

        throw apiErrorFor(0, null);
      }
    },
  };
}
