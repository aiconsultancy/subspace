/**
 * Services for tests: the app's own composition root, with an idle live
 * transport and retries that do not wait, signed in through the mock API.
 */
import { createServices } from "@/app/services.ts";
import { identityQuery } from "@/integrations/identity/queries.ts";
import { createPairingAdapter } from "@/lib/auth/pairing-adapter.ts";
import { createAdapter } from "@/lib/auth/session.ts";
import { memoryPairingStore } from "@/lib/pairing/store.ts";
import { mintSampleInvite } from "@/mocks/pairing-state.ts";
import { setAuthMode, setPersona } from "@/mocks/state.ts";

import { soleTab } from "./session-tabs.ts";

import type { ServicesOptions, Services } from "@/app/services.ts";
import type { SignInProvider } from "@/lib/runtime-config.ts";
import type { UpdateTransport } from "@/lib/live/transport.ts";
import type { Persona } from "@/mocks/state.ts";

/** A live transport that never delivers anything and ends on abort. */
export const idleTransport: UpdateTransport = {
  open: async ({ signal }) => {
    const { promise, resolve } = Promise.withResolvers<undefined>();

    if (signal.aborted) resolve(undefined);

    signal.addEventListener("abort", () => {
      resolve(undefined);
    });
    await promise;
  },
};

/**
 * The app's adapters, except that pairing keeps its key in memory: jsdom
 * has no IndexedDB.
 */
export async function createTestAdapter(provider: SignInProvider) {
  return provider.kind === "pairing"
    ? createPairingAdapter({ store: memoryPairingStore() })
    : createAdapter(provider);
}

/**
 * Test services whose pairing uses the browser's own store, as the app
 * does: in jsdom, which has no IndexedDB, pairing cannot keep a key.
 */
export function createBrowserStoreServices() {
  return createTestServices({ createAdapter });
}

/**
 * Test services whose pairing store will not save the paired key, as when
 * the disk is full: a failure that is not a refusal.
 */
export function createUnsavedPairingServices() {
  const store = memoryPairingStore();

  return createTestServices({
    createAdapter: async () =>
      createPairingAdapter({
        store: {
          ...store,
          writePaired: () => {
            throw new Error("The disk is full.");
          },
        },
      }),
  });
}

/**
 * The app's services with an idle live transport, and query retries that
 * keep the app's rules but do not wait.
 */
export function createTestServices(options: ServicesOptions = {}) {
  const services = createServices({
    transport: idleTransport,
    createAdapter: createTestAdapter,
    // Tests ask to load the configuration again; they never wait for it.
    configRetryDelayMs: () => 60 * 60 * 1000,
    // No other tabs unless a test opens them.
    tabs: soleTab(),
    ...options,
  });

  const defaults = services.queryClient.getDefaultOptions();

  services.queryClient.setDefaultOptions({
    ...defaults,
    queries: { ...defaults.queries, retryDelay: 0 },
  });

  return services;
}

/**
 * Signs `services` in through development sign-in as `persona`, leaving
 * `returnUrl` stored as the address to go to afterwards.
 */
export async function signInAs(
  services: Services,
  persona: Persona = "admin",
  returnUrl = "/",
) {
  setPersona(persona);
  await services.auth.initialise();
  await services.auth.signIn("dev", returnUrl);
}

/**
 * Services of an administrator who is signed in and known, as they are when
 * the shell shows a page: for a test of a part of one.
 */
export async function createPageServices(
  options?: Parameters<typeof createTestServices>[0],
) {
  const services = createTestServices(options);

  await signInAs(services);
  await services.queryClient.query(identityQuery(services.api));

  return services;
}

/**
 * Signs `services` in by pairing, as `persona`, with the mock configured
 * for pairing alone: the browser's key is the session.
 */
export async function pairAs(
  services: Services,
  persona: Persona = "admin",
  returnUrl = "/",
) {
  setAuthMode("pairing");
  setPersona(persona);
  await services.auth.initialise();
  await services.auth.signIn("pairing", returnUrl, {
    kind: "pairing",
    invite: mintSampleInvite(),
    label: "Test browser",
  });
}
