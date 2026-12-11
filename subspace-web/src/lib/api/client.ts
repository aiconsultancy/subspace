import createClient from "openapi-fetch";

import {
  AuthenticationRequiredError,
  TokenUnavailableError,
} from "@/lib/auth/adapter.ts";
import { apiErrorFor, toApiError } from "./errors.ts";

import type { ApiError } from "./errors.ts";
import type { paths } from "./generated/schema.d.ts";

export interface ApiClientOptions {
  /** A bearer token for each API call. */
  readonly getAccessToken: () => Promise<string>;
  /** Every failure passes through here first (401s, access required). */
  readonly onError?: (error: ApiError) => void;
  readonly fetch?: typeof globalThis.fetch;
}

/** The parts of an openapi-fetch result that `unwrap` reads. */
type Outcome<Data> =
  | { readonly data: Data; readonly error?: never; readonly response: Response }
  | {
      readonly data?: never;
      readonly error: unknown;
      readonly response: Response;
    };

type Success<Data> = Extract<Outcome<Data>, { readonly data: Data }>;

function succeeded<Data>(outcome: Outcome<Data>): outcome is Success<Data> {
  return outcome.response.ok;
}

/** True for a request to this origin's API, the only place the token goes. */
export function isApiRequest(url: string) {
  const target = new URL(url, globalThis.location.origin);

  return (
    target.origin === globalThis.location.origin &&
    target.pathname.startsWith("/api/")
  );
}

function tokenFailure(error: unknown) {
  if (error instanceof AuthenticationRequiredError)
    return apiErrorFor(401, null);

  if (error instanceof TokenUnavailableError) return apiErrorFor(0, null);

  return toApiError(error);
}

/**
 * The typed API client: openapi-fetch over the generated types, with the
 * bearer token added to same-origin `/api/` requests only. Call through
 * `unwrap`, which returns the data or throws an `ApiError`:
 *
 * ```ts
 * const me = await api.unwrap(api.client.GET("/api/v1/me"));
 * ```
 */
export function createApiClient(options: ApiClientOptions) {
  const fetcher =
    options.fetch ?? (async (request: Request) => globalThis.fetch(request));

  const client = createClient<paths>({
    baseUrl: globalThis.location.origin,
    fetch: fetcher,
  });

  client.use({
    async onRequest({ request }) {
      if (!isApiRequest(request.url)) return request;

      let token: string;

      try {
        token = await options.getAccessToken();
      } catch (error) {
        throw tokenFailure(error);
      }

      request.headers.set("Authorization", `Bearer ${token}`);

      return request;
    },
  });

  function fail(error: ApiError): never {
    options.onError?.(error);

    throw error;
  }

  async function unwrap<Data>(pending: Promise<Outcome<Data>>): Promise<Data> {
    let outcome: Outcome<Data>;

    try {
      outcome = await pending;
    } catch (error) {
      return fail(toApiError(error));
    }

    // A 204 has no body; its data is undefined, as its callers expect.
    if (succeeded(outcome)) return outcome.data;

    const { response } = outcome;

    return fail(
      apiErrorFor(
        response.status,
        outcome.error,
        response.headers.get("X-Correlation-Id"),
      ),
    );
  }

  return { client, unwrap, fail };
}

export type ApiClient = ReturnType<typeof createApiClient>;
