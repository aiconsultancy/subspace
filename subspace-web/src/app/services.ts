/**
 * The composition root: one sign-in session, API client, live connection
 * and query cache for the app, wired together. `main.tsx` builds it once;
 * tests build their own with `createServices`.
 */
import { createApiClient } from "@/lib/api/client.ts";
import {
  AuthSession,
  browserSessionTabs,
  createAdapter,
} from "@/lib/auth/session.ts";
import { LiveUpdates } from "@/lib/live/live-updates.ts";
import { createFetchTransport } from "@/lib/live/transport.ts";
import { createQueryClient } from "@/lib/query-client.ts";
import { loadRuntimeConfig } from "@/lib/runtime-config.ts";
import { noteAccessRequired } from "@/integrations/identity/queries.ts";

import { createAccessResets } from "./access-resets.ts";
import { liveCacheOptions } from "./live-cache.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { AccessResets } from "./access-resets.ts";
import type { ApiClient } from "@/lib/api/client.ts";
import type { AuthSessionOptions } from "@/lib/auth/session.ts";
import type { UpdateTransport } from "@/lib/live/transport.ts";

export interface Services {
  readonly auth: AuthSession;
  /** Forget data held under old access; see `access-resets.ts`. */
  readonly accessResets: AccessResets;
  readonly api: ApiClient;
  readonly live: LiveUpdates;
  readonly queryClient: QueryClient;
}

export interface ServicesOptions {
  readonly queryClient?: QueryClient;
  readonly loadConfig?: AuthSessionOptions["loadConfig"];
  readonly createAdapter?: AuthSessionOptions["createAdapter"];
  readonly configRetryDelayMs?: AuthSessionOptions["retryDelayMs"];
  /** The other tabs of this browser; the browser's own by default. */
  readonly tabs?: AuthSessionOptions["tabs"];
  readonly transport?: UpdateTransport;
}

export function createServices(options: ServicesOptions = {}): Services {
  const queryClient = options.queryClient ?? createQueryClient();
  const accessResets = createAccessResets();

  const auth = new AuthSession({
    loadConfig: options.loadConfig ?? (async () => loadRuntimeConfig()),
    createAdapter: options.createAdapter ?? createAdapter,
    tabs: options.tabs ?? browserSessionTabs(),
    ...(options.configRetryDelayMs && {
      retryDelayMs: options.configRetryDelayMs,
    }),
  });

  const getAccessToken = async () => auth.getAccessToken();

  const api = createApiClient({
    getAccessToken,
    onError: (error) => {
      if (error.kind === "unauthorised") auth.noteUnauthorised();

      if (error.kind === "accessRequired") noteAccessRequired(queryClient);
    },
  });

  const cache = liveCacheOptions(queryClient, api);

  const live = new LiveUpdates({
    transport: options.transport ?? createFetchTransport(getAccessToken),
    ...cache,
    onUnauthorised: () => {
      auth.noteUnauthorised();
    },
  });

  /**
   * Forgets everything held for the person: the live stream, the query
   * cache and other caches. It runs whenever a session ends (sign-out,
   * expiry, a refused key) and when a different account signs in.
   */
  const forgetSession = () => {
    live.stop();
    queryClient.clear();
    accessResets.run();
  };

  auth.onEnded(forgetSession);

  let signedInAs: string | null = null;

  auth.subscribe(() => {
    const { status, provider, account } = auth.getState();

    if (status !== "signedIn") return;

    const who = JSON.stringify([provider, account?.username, account?.name]);

    if (signedInAs !== null && signedInAs !== who) forgetSession();

    signedInAs = who;
  });

  live.subscribe((event) => {
    if (event.type === "accessChanged") accessResets.run();
  });

  /* What the stream depends on: the access mode and the readable projects. */
  const streamScope = () => {
    const keys = cache.readableKeys();

    return JSON.stringify([
      cache.accessOnlyAllowed(),
      keys ? [...keys].toSorted() : null,
    ]);
  };

  let scope = streamScope();

  // A loaded identity or project directory that changes the access mode or
  // the readable projects can change the stream. Other loads, such as the
  // identity reload after every reconnection, leave it alone.
  queryClient.getQueryCache().subscribe((event) => {
    const { queryHash } = event.query;

    if (
      event.type !== "updated" ||
      event.action.type !== "success" ||
      !(
        queryHash.startsWith('["identity"') ||
        queryHash.startsWith('["projects"')
      )
    )
      return;

    const next = streamScope();

    if (next === scope) return;

    scope = next;
    live.refresh();
  });

  return { auth, accessResets, api, live, queryClient };
}
