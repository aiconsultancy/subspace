import { DevicePairing } from "@/lib/pairing/device-pairing.ts";
import { PairingRefusedError } from "@/lib/pairing/refusals.ts";
import { indexedDbPairingStore } from "@/lib/pairing/store.ts";

import { AuthenticationRequiredError } from "./adapter.ts";

import type { AuthAccount, AuthAdapter, SignInDetails } from "./adapter.ts";
import type { AuthNotice } from "./session.ts";
import type { PairedDevice, PairingStore } from "@/lib/pairing/store.ts";

export interface PairingAdapterOptions {
  readonly store?: PairingStore;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  /** Opens the pairing page; a full navigation by default. */
  readonly openPairingPage?: () => void;
}

/** Forgets the key; when storage has gone away, it is gone with it. */
async function forgetQuietly(pairing: DevicePairing) {
  try {
    await pairing.forget();
  } catch {
    // Nothing is left to forget.
  }
}

/** The app path of the pairing page. */
export const pairingPagePath = "/pair";

function accountOf(device: PairedDevice): AuthAccount {
  return device.account;
}

/**
 * Sign-in with this browser's own key (workstation pairing). It is loaded
 * only when the configuration offers pairing and someone uses it, with the
 * key and certificate code. `signIn` with an invite pairs the browser;
 * without one it opens the pairing page. Each `getAccessToken` signs a new
 * device token, since the API accepts a token once.
 */
export function createPairingAdapter(
  options: PairingAdapterOptions = {},
): AuthAdapter {
  const pairing = new DevicePairing({
    store: options.store ?? indexedDbPairingStore(),
    http: {
      fetch:
        options.fetch ?? (async (input, init) => globalThis.fetch(input, init)),
      now: options.now ?? Date.now,
    },
  });

  /** Set when the adapter itself asked for sign-in, so the key is kept. */
  let refusedHere = false;
  let notice: AuthNotice = "expired";

  return {
    kind: "pairing",

    async initialise() {
      try {
        const device = await pairing.restore();

        return device ? accountOf(device) : null;
      } catch {
        return null;
      }
    },

    async signIn(details?: SignInDetails) {
      if (details?.invite === undefined) {
        (
          options.openPairingPage ??
          (() => {
            globalThis.location.assign(pairingPagePath);
          })
        )();

        // The page is leaving; this sign-in never completes here.
        return Promise.withResolvers<never>().promise;
      }

      const device = await pairing.pair({
        invite: details.invite,
        label: details.label ?? null,
      });

      refusedHere = false;
      notice = "expired";

      return accountOf(device);
    },

    async signOut() {
      await pairing.signOut();
    },

    async getAccessToken() {
      if (!pairing.current()) {
        refusedHere = true;

        throw new AuthenticationRequiredError();
      }

      try {
        return await pairing.token();
      } catch (error) {
        if (!(error instanceof PairingRefusedError)) throw error;

        // Pairing was turned off: ask for sign-in, but keep the key.
        refusedHere = true;

        throw new AuthenticationRequiredError();
      }
    },

    onUnauthorised() {
      if (refusedHere) {
        refusedHere = false;
        notice = "expired";

        return;
      }

      // A fresh token from this key was refused, so the device was revoked or
      // its person can no longer sign in. The key is no use any more.
      notice = "unpaired";
      void forgetQuietly(pairing);
    },

    unauthorisedNotice: () => notice,
  };
}
