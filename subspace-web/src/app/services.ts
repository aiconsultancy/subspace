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
import { lazyTransport } from "@/lib/live/lazy-transport.ts";
import { LiveUpdates } from "@/lib/live/live-updates.ts";
import { createQueryClient } from "@/lib/query-client.ts";
import { loadRuntimeConfig } from "@/lib/runtime-config.ts";
import { noteAccessRequired } from "@/integrations/identity/queries.ts";

import { createCatalogueTrail, forgetRecordReads } from "./access-reads.ts";
import { createAccessResets } from "./access-resets.ts";
import { liveCacheOptions, watchStreamScope } from "./live-cache.ts";

import type { AccessResets } from "./access-resets.ts";
import type { ApiClient } from "@/lib/api/client.ts";
import type { AuthSessionOptions } from "@/lib/auth/session.ts";

type QueryClient = ReturnType<typeof createQueryClient>;

export interface Services {
  readonly auth: AuthSession;
  /** Forget data held under old access; see `access-resets.ts`. */
  readonly accessResets: AccessResets;
  /**
   * Forget what belongs to the person's session, such as files still being
   * sent: these run when a session ends or a different account signs in,
   * but not on an access change.
   */
  readonly sessionResets: AccessResets;
  readonly catalogueTrail: ReturnType<typeof createCatalogueTrail>;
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
  readonly transport?: ReturnType<typeof lazyTransport>;
}

export function createServices(options: ServicesOptions = {}): Services {
  const queryClient = options.queryClient ?? createQueryClient();
  const accessResets = createAccessResets();
  const sessionResets = createAccessResets();
  const catalogueTrail = createCatalogueTrail();
  accessResets.register(catalogueTrail.clear);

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
  let position: string | null = null;

  // The reply to `/me` comes before anything that a page reads.
  api.client.use({
    onResponse: ({ response }) => {
      position = response.headers.get("Updates-Position") ?? position;
    },
  });

  const live = new LiveUpdates({
    transport: options.transport ?? lazyTransport(getAccessToken),
    ...cache,
    startPosition: () => position,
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
    sessionResets.run();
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

    if (
      event.type === "directoryChanged" ||
      (event.type === "ready" && event.reconnected)
    )
      cache.refreshWorkScope();
  });

  // Records and their key tiles are forgotten with the access they were read under.
  accessResets.register(() => {
    forgetRecordReads(queryClient);
  });

  // The stream follows the access mode and the readable projects.
  watchStreamScope(queryClient, cache, () => {
    live.refresh();
  });

  return {
    auth,
    accessResets,
    sessionResets,
    catalogueTrail,
    api,
    live,
    queryClient,
  };
}
