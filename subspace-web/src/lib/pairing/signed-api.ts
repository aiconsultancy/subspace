/**
 * The API as a device key sees it: the app's typed API client, with a
 * freshly signed device token on every request (the API accepts each
 * token once). It is used before the app's session is signed in, to
 * confirm a key and to tidy up at sign-out.
 */
import { fetchMe } from "@/integrations/identity/api.ts";
import { fetchOwnDevices } from "@/integrations/pairing/api.ts";
import { createApiClient } from "@/lib/api/client.ts";
import { isApiError } from "@/lib/api/errors.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { Me } from "@/integrations/identity/types.ts";
import type { PairingHttp } from "./client.ts";
import type { PairedAccount } from "./store.ts";

/** `/me` with a key: who it signs in as, or why that is not known. */
export type Signer = Me | "unauthorised" | "unknown";

/** An API client that signs each request with `sign`; `signal` aborts them all. */
export function signedApi(
  sign: () => Promise<string>,
  http: PairingHttp,
  signal?: AbortSignal,
): ApiClient {
  return createApiClient({
    getAccessToken: sign,
    fetch: async (input, init) =>
      http.fetch(input, signal ? { ...init, signal } : init),
  });
}

/**
 * `/me` through `api`. A 401 means the key proves nothing: unknown,
 * revoked, its person can no longer sign in, or not yet committed.
 */
export async function signerOf(api: ApiClient): Promise<Signer> {
  try {
    return await fetchMe(api);
  } catch (error) {
    return isApiError(error, "unauthorised") ? "unauthorised" : "unknown";
  }
}

/** The person's devices, or undefined when they cannot be read. */
export async function devicesOf(api: ApiClient) {
  try {
    return await fetchOwnDevices(api);
  } catch {
    return;
  }
}

/** Who a key signs in as, to show. */
export function accountOf(me: Me): PairedAccount {
  return { name: me.displayName, username: me.username };
}
